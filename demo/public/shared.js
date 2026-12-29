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

// 单腕 6 轴 IMU 识别器：重力分离 + 完整起伏峰检测 + 深蹲双峰配对 + 动作互斥
// TUNING 全部为 [PLACEHOLDER]，真机实测后校准；运动量按次数对等，幅度仅做识别归一化
class ImuRecognizer {
  constructor(role, onAction, onSignal, onHint) {
    this.role = role;
    this.onAction = onAction;
    this.onSignal = onSignal || (() => {});
    this.onHint = onHint || (() => {});
    this.active = false;
    this.peak = 1.0;
    this.noiseFloor = 0;
    this.noiseSum = 0;
    this.noiseN = 0;
    this.gravity = null;            // 无线性加速度接口时，低通估计重力向量
    this.win = { energy: 0, lin: 0, gyro: 0, at: 0 };
    this.calibrating = false;
    this.calibStart = 0;
    this.calibPeaks = [];
    this.calibReps = 0;
    this.calibLastPeakAt = 0;
    this.calibReport = null;
    this.lastFire = 0;
    this.lastHintAt = 0;
    this.lastPeakAt = 0;
    this.lastJumpAt = 0;
    this._squatFirstAt = 0;
    this._suppressUntil = 0;
    this.lastActiveAt = Date.now();
    this.circleAcc = { alpha: 0, beta: 0, gamma: 0 };
    this.circleStart = 0;
    this.diag = { squat: 0, slash: 0, arm_raise: 0, pray: 0, jump: 0, circle: 0, hints: 0, emitLog: [] };
    this.TUNING = {
      sampleHz: 50,
      calibReps: 3,              // 3 次示范自动完成标定，替代固定计时
      calibMaxMs: 12000,         // 超时兜底进入宽松模式，绝不阻塞开局
      calibPeakMinG: 0.7,        // 单次示范的最小有效峰值
      noiseFloorMul: 3.0,        // 静止噪声基线的阈值倍数，抑制误触
      gravityAlpha: 0.15,        // 重力低通系数（实现常量）
      fallEdgeRatio: 0.62,       // 峰值回落判定比例（实现常量）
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
    this.noiseSum = 0;
    this.noiseN = 0;
    this.gravity = null;
    this.win = { energy: 0, lin: 0, gyro: 0, at: 0 };
    this._squatFirstAt = 0;
    this._suppressUntil = 0;
    this.calibReport = null;
    this.onHint('标定开始：静止 1 秒后做 3 次本角色主动作，做完自动结束');
  }

  get scale() {
    return Math.max(0.6, Math.min(1.6, this.peak / 1.0));
  }

  // 静止噪声基线与个人峰值共同决定阈值，兼顾防误触与不扫兴
  get accScale() {
    return Math.max(this.scale, Math.min(1.6, this.noiseFloor * this.TUNING.noiseFloorMul / 1.0));
  }

  _hint(text) {
    const now = Date.now();
    if (now - this.lastHintAt < 2600) return;
    this.lastHintAt = now;
    this.diag.hints += 1;
    this.onHint(text);
  }

  _emit(action, amplitude) {
    const now = Date.now();
    if (now - this.lastFire < this.TUNING.cooldownMs) return false;
    this.lastFire = now;
    this.lastActiveAt = now;
    const ratio = Math.max(0.2, Math.min(1.2, amplitude / Math.max(0.3, this.peak)));
    this._suppressUntil = Math.max(this._suppressUntil, now + ({
      jump: 700, slash: 600, arm_raise: 700, pray: 450, squat: 220, circle: 600
    }[action] || 300));
    this.diag[action] = (this.diag[action] || 0) + 1;
    this.diag.emitLog.unshift({ t: now, action, amp: Number(ratio.toFixed(2)) });
    if (this.diag.emitLog.length > 30) this.diag.emitLog.pop();
    this.onAction({ role: this.role, action, amplitudeRatio: Number(ratio.toFixed(2)), eventTimestampMs: now });
    return true;
  }

  _finishCalibration(reason) {
    this.calibrating = false;
    if (this.calibPeaks.length) {
      this.calibPeaks.sort((x, y) => x - y);
      const p90 = this.calibPeaks[Math.floor(this.calibPeaks.length * 0.9)];
      this.peak = Math.max(0.6, Math.min(2.5, p90));
    }
    this.calibReport = {
      reason, peak: Number(this.peak.toFixed(2)),
      noiseFloor: Number(this.noiseFloor.toFixed(3)),
      accScale: Number(this.accScale.toFixed(2)),
      scale: Number(this.scale.toFixed(2)),
      reps: this.calibReps
    };
    if (reason === 'timeout') {
      this.onHint(`标定超时，已用宽松模式开始：个人峰值 ${this.peak.toFixed(2)}，动作照常算数`);
    } else if (this.peak < 0.8) {
      this.onHint(`标定完成：峰值 ${this.peak.toFixed(2)}，下次动作再大一点更稳`);
    } else {
      this.onHint(`标定完成：个人峰值 ${this.peak.toFixed(2)}，可以开玩啦`);
    }
    api('/api/calibrate', { role: this.role, peak: this.peak }).catch(() => {});
  }

  // 一次「上升→回落」的完整起伏，作为一次候选动作峰
  _onPeak(p) {
    const { energy, at, lin, gyro, now } = p;
    const t = this.TUNING;
    const scale = this.scale, accScale = this.accScale;

    if (this.calibrating) {
      if (at - this.calibStart > 800 && energy >= t.calibPeakMinG && at - this.calibLastPeakAt > 350) {
        this.calibReps += 1;
        this.calibPeaks.push(energy);
        this.calibLastPeakAt = at;
        this.onHint(`标定 ${this.calibReps} / ${t.calibReps} · 继续做`);
        if (this.calibReps >= t.calibReps) this._finishCalibration('reps');
      }
      return;
    }
    // 动作互斥：一次大动作结束后短时间内不再派生第二种动作
    if (now < this._suppressUntil) return;

    // 大幅冲击：开合跳优先，并屏蔽随后的回落峰被误判成深蹲
    if (lin > t.jumpAccG * accScale && now - this.lastJumpAt > t.jumpMinGapMs) {
      this.lastJumpAt = now;
      this._squatFirstAt = 0;
      this._emit('jump', Math.max(lin / 2.2, 1.0));
      return;
    }

    // 战士：腕部角速度达阈值才算挥砍（纯加速度峰留给深蹲双峰）
    if (this.role === 'adult') {
      if (gyro > t.slashGyro * scale) {
        this._squatFirstAt = 0;
        this._emit('slash', Math.max(gyro / 45, 1.0));
        return;
      }
      this._squatPair(at, lin, now);
      return;
    }

    // 祭祀：举臂需明显旋转 + 抬升，避免深蹲起身峰被当成举臂
    const raiseGyro = t.armRaiseGyro * scale;
    const raiseAcc = t.armRaiseAccG * accScale;
    const isRaise = gyro > raiseGyro || (lin > raiseAcc && gyro > raiseGyro * 0.45);
    if (isRaise) {
      this._squatFirstAt = 0;
      this._emit('arm_raise', Math.max(lin, gyro / 45, 1.0));
      return;
    }
    const isPray = gyro > t.prayGyro * scale || (lin > t.prayAccG * accScale && gyro > 35);
    if (isPray) {
      this._squatFirstAt = 0;
      this._emit('pray', Math.max(lin, gyro / 45, 1.0));
      return;
    }
    const nearRaise = gyro > raiseGyro * t.armRaiseNearMul || lin > raiseAcc * t.armRaiseNearMul;
    if (nearRaise && this.calibReport) this._hint('再举高一点！举过肩膀就会被看到');
    this._squatPair(at, lin, now);
  }

  // 深蹲 = 下蹲峰 + 起身峰（间隔在 squatMinGapMs..squatMaxGapMs 内）
  _squatPair(at, lin, now) {
    const t = this.TUNING;
    const accScale = this.accScale;
    if (lin < t.squatThresholdG * accScale) return;
    if (this._squatFirstAt) {
      const gap = at - this._squatFirstAt;
      if (gap >= t.squatMinGapMs && gap <= t.squatMaxGapMs) {
        if (lin >= t.squatPeakG * accScale && at - this.lastPeakAt >= t.squatMinGapMs) {
          this.lastPeakAt = at;
          this._emit('squat', lin);
        }
        this._squatFirstAt = 0;
      } else if (gap > t.squatMaxGapMs) {
        this._squatFirstAt = at;
      }
    } else {
      this._squatFirstAt = at;
    }
  }

  _onMotion(e) {
    if (!this.active) return;
    const a = e.acceleration || e.accelerationIncludingGravity;
    if (!a) return;
    const ax = Number(a.x) || 0, ay = Number(a.y) || 0, az = Number(a.z) || 0;
    let lx = ax, ly = ay, lz = az;
    if (e.acceleration && (ax || ay || az)) {
      // 浏览器已提供去重力线性加速度
    } else {
      // Android 多数只给含重力值：低通估计重力并扣除，阈值才能跨设备可比
      if (!this.gravity) this.gravity = { x: ax, y: ay, z: az };
      else {
        const al = this.TUNING.gravityAlpha;
        this.gravity.x = this.gravity.x * (1 - al) + ax * al;
        this.gravity.y = this.gravity.y * (1 - al) + ay * al;
        this.gravity.z = this.gravity.z * (1 - al) + az * al;
      }
      lx = ax - this.gravity.x;
      ly = ay - this.gravity.y;
      lz = az - this.gravity.z;
    }
    let gx = 0, gy = 0, gz = 0;
    if (e.rotationRate) {
      gx = Number(e.rotationRate.alpha) || 0;
      gy = Number(e.rotationRate.beta) || 0;
      gz = Number(e.rotationRate.gamma) || 0;
    }
    const linMag = Math.sqrt(lx * lx + ly * ly + lz * lz);
    const gyroMag = Math.sqrt(gx * gx + gy * gy + gz * gz);
    const rawMag = Math.sqrt(ax * ax + ay * ay + az * az);
    const now = Date.now();
    const energy = Math.max(linMag, gyroMag / 45);

    if (this.calibrating && now - this.calibStart <= 800) {
      this.noiseSum += linMag;
      this.noiseN += 1;
      this.noiseFloor = this.noiseN ? this.noiseSum / this.noiseN : 0;
    }

    // 累计完整起伏窗
    if (energy >= this.win.energy) {
      this.win.energy = energy;
      this.win.at = now;
    }
    this.win.lin = Math.max(this.win.lin, linMag);
    this.win.gyro = Math.max(this.win.gyro, gyroMag);
    if (this.win.energy > 0.08 && now - this.win.at >= 60 && energy < this.win.energy * this.TUNING.fallEdgeRatio) {
      const peak = this.win.energy, at = this.win.at, lin = this.win.lin, gyro = this.win.gyro;
      this.win = { energy: 0, lin: 0, gyro: 0, at: 0 };
      this._onPeak({ energy: peak, at, lin, gyro, now });
    } else if (this.win.energy && now - this.win.at > 1500) {
      this.win = { energy: 0, lin: 0, gyro: 0, at: 0 };
    }

    // 画圈：只累计「温和旋转」，大幅挥砍/举臂/跳跃不参与，避免一次动作多报
    const t = this.TUNING;
    const capGyro = (this.role === 'adult' ? t.slashGyro : t.armRaiseGyro) * this.scale;
    if (!this.calibrating && now > this._suppressUntil && gyroMag < capGyro && linMag < t.jumpAccG * this.accScale) {
      if (!this.circleStart) this.circleStart = now;
      if (now - this.circleStart > t.circleWindowMs) {
        this.circleStart = now;
        this.circleAcc = { alpha: 0, beta: 0, gamma: 0 };
      }
      const axes = [gx, gy, gz];
      let main = 0;
      for (let i = 0; i < 3; i++) if (Math.abs(axes[i]) > Math.abs(axes[main])) main = i;
      const key = ['alpha', 'beta', 'gamma'][main];
      this.circleAcc[key] += Math.abs(axes[main]) * 0.02;
      if (Math.abs(this.circleAcc[key]) >= t.circleDeg * this.scale) {
        const deg = Math.abs(this.circleAcc[key]);
        this.circleAcc = { alpha: 0, beta: 0, gamma: 0 };
        this.circleStart = now;
        this._emit('circle', Math.max(1.0, deg / 60));
      }
    }

    this.onSignal(null, {
      accMag: linMag, rawAcc: rawMag, gyroMag, peak: this.peak,
      noiseFloor: this.noiseFloor, scale: this.scale, accScale: this.accScale,
      calibrating: this.calibrating, calibReps: this.calibReps, diag: this.diag
    });
  }
}
