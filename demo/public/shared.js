function api(path, body) {
  return fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  }).then(r => r.json());
}

function connectStream(onSnapshot) {
  let es = null;
  function open() {
    const clientId = sessionStorage.getItem('coopClientId');
    const qs = clientId ? `?clientId=${encodeURIComponent(clientId)}` : '';
    es = new EventSource('/api/stream' + qs);
    es.addEventListener('snapshot', e => {
      try { onSnapshot(JSON.parse(e.data)); } catch (_) {}
    });
    es.onerror = () => {
      es.close();
      setTimeout(open, 1200);
    };
  }
  open();
  return () => { if (es) es.close(); };
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmtClock(ts) {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

// 语音口令：平板默认开、手机默认关（避免三方同时播报吵闹）；不支持时静默降级
class VoiceCoach {
  constructor(storageKey, defaultOn) {
    this.storageKey = storageKey;
    this.enabled = localStorage.getItem(storageKey) !== null
      ? localStorage.getItem(storageKey) === '1' : defaultOn;
    this.lastText = '';
    this.lastAt = 0;
    this.minGapMs = 1400;
    this.voice = null;
    this._pickVoice();
    if (typeof speechSynthesis !== 'undefined') {
      speechSynthesis.onvoiceschanged = () => this._pickVoice();
    }
  }
  _pickVoice() {
    if (typeof speechSynthesis === 'undefined') return;
    const list = speechSynthesis.getVoices() || [];
    this.voice = list.find(v => /zh[-_]CN/i.test(v.lang)) || list.find(v => /^zh/i.test(v.lang)) || null;
  }
  unlock() {
    if (typeof speechSynthesis === 'undefined') return;
    try {
      speechSynthesis.resume();
      const u = new SpeechSynthesisUtterance('');
      u.volume = 0;
      speechSynthesis.speak(u);
    } catch (_) {}
    this._pickVoice();
  }
  setEnabled(on) {
    this.enabled = !!on;
    localStorage.setItem(this.storageKey, this.enabled ? '1' : '0');
    if (!this.enabled) this.cancel();
    return this.enabled;
  }
  cancel() {
    if (typeof speechSynthesis === 'undefined') return;
    try { speechSynthesis.cancel(); } catch (_) {}
    this.lastText = '';
    this.lastAt = 0;
  }
  say(text, priority) {
    if (!this.enabled || !text || typeof speechSynthesis === 'undefined') return;
    const now = Date.now();
    if (text === this.lastText && now - this.lastAt < this.minGapMs) return;
    if (!priority && now - this.lastAt < this.minGapMs) return;
    this.lastText = text;
    this.lastAt = now;
    try {
      speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(text);
      u.lang = 'zh-CN';
      if (this.voice) u.voice = this.voice;
      u.rate = 1.05;
      u.volume = 0.9;
      speechSynthesis.speak(u);
    } catch (_) {}
  }
}

class ImuRecognizer {
  constructor(role, onAction, onSignal, onHint) {
    this.role = role;
    this.onAction = onAction;
    this.onSignal = onSignal || (() => {});
    this.onHint = onHint || (() => {});
    this.active = false;
    this.peak = 1.0;
    this.noiseFloor = 0;
    this.calibrating = false;
    this.calibStart = 0;
    this.calibPeaks = [];
    this.calibReps = 0;
    this.calibLastPeakAt = 0;
    this.lastFire = 0;
    this.lastHintAt = 0;
    this.lowSince = 0;
    this.lastPeakAt = 0;
    this.lastJumpAt = 0;
    this.lastActiveAt = Date.now();
    this.circleAcc = { alpha: 0, beta: 0, gamma: 0 };
    this.circleStart = 0;
    // 所有阈值均 [PLACEHOLDER]，须真机对测校准；运动量按次数对等，幅度仅做识别归一化
    this.TUNING = {
      sampleHz: 50,
      calibReps: 3,              // 3 次示范自动完成标定，替代固定计时
      calibMaxMs: 12000,         // 超时兜底进入宽松模式，绝不阻塞开局
      calibPeakMinG: 0.7,        // 单次示范的最小有效峰值
      noiseFloorMul: 3.0,        // 静止噪声基线的阈值倍数，抑制误触
      squatThresholdG: 0.55,
      squatPeakG: 1.35,
      squatMinGapMs: 350,
      squatMaxGapMs: 1400,
      jumpAccG: 2.6,
      jumpMinGapMs: 280,
      slashGyro: 380,
      armRaiseGyro: 170,
      armRaiseAccG: 1.55,
      armRaiseNearMul: 0.55,     // 接近但未达举臂阈值 → 柔提示「再举高一点」
      prayGyro: 110,
      prayAccG: 1.25,
      circleDeg: 180,
      circleWindowMs: 1600,
      cooldownMs: 300,
      idleHintMs: 4500           // 连续无有效动作时的柔提示间隔
    };
    this._onMotion = this._onMotion.bind(this);
  }

  requestPermission() {
    if (typeof DeviceMotionEvent !== 'undefined' && typeof DeviceMotionEvent.requestPermission === 'function') {
      return DeviceMotionEvent.requestPermission();
    }
    return Promise.resolve('granted');
  }

  async start() {
    const perm = await this.requestPermission();
    if (perm !== 'granted') throw new Error('动作权限未授予：' + perm);
    if (this.active) return;
    this.active = true;
    this.lastActiveAt = Date.now();
    window.addEventListener('devicemotion', this._onMotion, { passive: true });
  }

  stop() {
    this.active = false;
    window.removeEventListener('devicemotion', this._onMotion);
  }

  startCalibration() {
    this.calibrating = true;
    this.calibStart = Date.now();
    this.calibPeaks = [];
    this.calibReps = 0;
    this.calibLastPeakAt = 0;
    this.noiseFloor = 0;
    this.onHint('标定开始：做 3 次本角色主动作，做完自动结束');
  }

  get scale() {
    return Math.max(0.6, Math.min(1.6, this.peak / 1.0));
  }

  // 静止基线 + 个人峰值共同决定阈值，兼顾防误触与不扫兴
  get accScale() {
    return Math.max(this.scale, Math.min(1.6, this.noiseFloor * this.TUNING.noiseFloorMul / 1.0));
  }

  _hint(text) {
    const now = Date.now();
    if (now - this.lastHintAt < 2600) return;
    this.lastHintAt = now;
    this.onHint(text);
  }

  _emit(action, amplitude) {
    const now = Date.now();
    if (now - this.lastFire < this.TUNING.cooldownMs) return;
    this.lastFire = now;
    this.lastActiveAt = now;
    const ratio = Math.max(0.2, Math.min(1.2, amplitude / Math.max(0.3, this.peak)));
    this.onAction({ role: this.role, action, amplitudeRatio: Number(ratio.toFixed(2)), eventTimestampMs: now });
  }

  _finishCalibration(reason) {
    this.calibrating = false;
    if (this.calibPeaks.length) {
      this.calibPeaks.sort((x, y) => x - y);
      const p90 = this.calibPeaks[Math.floor(this.calibPeaks.length * 0.9)];
      this.peak = Math.max(0.6, Math.min(2.5, p90));
    }
    if (reason === 'timeout') {
      this.onHint(`标定超时，已用宽松模式开始：个人峰值 ${this.peak.toFixed(2)}，动作照常算数`);
    } else if (this.peak < 0.8) {
      this.onHint(`标定完成：峰值 ${this.peak.toFixed(2)}，下次动作再大一点更稳`);
    } else {
      this.onHint(`标定完成：个人峰值 ${this.peak.toFixed(2)}，可以开玩啦`);
    }
    api('/api/calibrate', { role: this.role, peak: this.peak }).catch(() => {});
  }

  _onMotion(e) {
    if (!this.active) return;
    const a = e.acceleration || e.accelerationIncludingGravity;
    if (!a) return;
    const ax = Number(a.x) || 0, ay = Number(a.y) || 0, az = Number(a.z) || 0;
    let gx = 0, gy = 0, gz = 0;
    if (e.rotationRate) {
      gx = Number(e.rotationRate.alpha) || 0;
      gy = Number(e.rotationRate.beta) || 0;
      gz = Number(e.rotationRate.gamma) || 0;
    }
    const accMag = Math.sqrt(ax * ax + ay * ay + az * az);
    const gyroMag = Math.sqrt(gx * gx + gy * gy + gz * gz);
    const now = Date.now();
    const energy = Math.max(accMag, gyroMag / 45);

    if (this.calibrating) {
      // 开头 800 ms 取静止基线，用于抑制静止误触
      if (now - this.calibStart <= 800 && this.calibPeaks.length < 40) {
        this.noiseFloor = Math.max(this.noiseFloor, Math.min(0.45, accMag));
      } else {
        this.calibPeaks.push(energy);
        if (energy > this.TUNING.calibPeakMinG && now - this.calibLastPeakAt > 350) {
          this.calibReps += 1;
          this.calibLastPeakAt = now;
          this.onHint(`标定 ${this.calibReps} / ${this.TUNING.calibReps} · 继续做`);
        }
      }
      if (this.calibReps >= this.TUNING.calibReps) this._finishCalibration('reps');
      else if (now - this.calibStart > this.TUNING.calibMaxMs) this._finishCalibration('timeout');
    }

    this.onSignal(null, { accMag, gyroMag, peak: this.peak });

    // 双端对等动作：深蹲、开合跳、画圈（Lv3/Lv4 解锁后生效）
    const lowThreshold = this.TUNING.squatThresholdG * this.accScale;
    const highThreshold = this.TUNING.squatPeakG * this.accScale;
    if (accMag < lowThreshold) {
      if (!this.lowSince) this.lowSince = now;
    } else if (accMag > highThreshold && this.lowSince) {
      const gap = now - this.lastPeakAt;
      if (gap >= this.TUNING.squatMinGapMs && gap <= this.TUNING.squatMaxGapMs) {
        this._emit('squat', Math.max(accMag, 1.0));
        this.lastPeakAt = now;
      }
      this.lowSince = 0;
    }
    if (accMag > this.TUNING.jumpAccG * this.accScale && now - this.lastJumpAt > this.TUNING.jumpMinGapMs) {
      this.lastJumpAt = now;
      this._emit('jump', Math.max(accMag / 2.2, 1.0));
    }
    const axes = [gx, gy, gz];
    let main = 0;
    for (let i = 0; i < 3; i++) if (Math.abs(axes[i]) > Math.abs(axes[main])) main = i;
    if (!this.circleStart) this.circleStart = now;
    if (now - this.circleStart > this.TUNING.circleWindowMs) {
      this.circleStart = now;
      this.circleAcc = { alpha: 0, beta: 0, gamma: 0 };
    }
    const key = ['alpha', 'beta', 'gamma'][main];
    this.circleAcc[key] += Math.abs(axes[main]) * 0.02;
    if (Math.abs(this.circleAcc[key]) >= this.TUNING.circleDeg * this.scale) {
      this._emit('circle', Math.max(1.0, Math.abs(this.circleAcc[key]) / 60));
      this.circleAcc = { alpha: 0, beta: 0, gamma: 0 };
      this.circleStart = now;
    }

    if (this.role === 'adult') {
      if (gyroMag > this.TUNING.slashGyro * this.scale) {
        this._emit('slash', Math.max(gyroMag / 45, 1.0));
      }
      return;
    }

    // 祭祀：大幅举臂（解围）优先于中幅祈光，避免同一动作双报
    const raiseGyro = this.TUNING.armRaiseGyro * this.scale;
    const raiseAcc = this.TUNING.armRaiseAccG * this.accScale;
    const nearMul = this.TUNING.armRaiseNearMul;
    if (gyroMag > raiseGyro || accMag > raiseAcc) {
      this._emit('arm_raise', Math.max(accMag, gyroMag / 45, 1.0));
    } else if (gyroMag > raiseGyro * nearMul || accMag > raiseAcc * nearMul) {
      // 接近阈值但未触发 → 柔提示，不判失败
      this._hint('再举高一点！举过肩膀就会被看到');
    } else if (gyroMag > this.TUNING.prayGyro * this.scale || accMag > this.TUNING.prayAccG * this.accScale) {
      this._emit('pray', Math.max(accMag, gyroMag / 45, 1.0));
    }
  }
}
