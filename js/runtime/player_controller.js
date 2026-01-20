import { vec3 } from 'gl-matrix';

export class PlayerController {
  constructor({ getHeightAtXY }) {
    this.getHeightAtXY = getHeightAtXY;
    this.enabled = false;
    this.viewMode = 'third'; // 'third' | 'first'

    // Map/data-space: x,y on ground plane; z is up.
    this.pos = { x: 0, y: 0, z: 0 };
    this.eyeHeight = 1.2;

    // Simple vertical physics + ground collision (terrain).
    // Units are meters; gravity is in m/s^2.
    this.standingOffset = 0.05; // keep feet slightly above terrain to avoid visual "sinking"
    this.gravity = 28.0;
    this._vz = 0.0;
    this._onGround = false;
    this.maxSnapDown = 0.75; // if ground drops less than this, stick to it (prevents tiny "floating")

    // Follow camera tuning (world-space: Y up)
    this.camDist = 10.0;
    this.camHeight = 4.5;
    this.camSide = 0.0; // over-shoulder offset (meters). 0 = centered
    this._camSideTarget = 0.0;
    this.yawRad = 0.0;
    this.pitchRad = -0.15;
    this._tmpForward = vec3.create();
    this._tmpRight = vec3.create();
    this._tmpUp = vec3.fromValues(0, 1, 0);

    // Movement feel (inertia) — closer to Third-Person-MC than instant velocity
    this._vel = { x: 0, y: 0 }; // x/z-plane velocity in "data space" (x,y)
    this.walkSpeed = 10.0;
    this.runSpeed = 18.0;
    this.accel = 42.0; // higher = snappier
    this.decel = 28.0; // higher = stops faster

    // Camera rig smoothing + juice
    this.enableCameraSmoothing = true;
    this.cameraSmoothPos = 18.0; // higher = less lag (position)
    this.cameraSmoothTarget = 26.0; // higher = less lag (look-at)
    this.enableBobbing = true;
    this.bobPhase = 0.0;
    this.bobFreq = 1.8; // scales with speed
    this.bobAmpY = 0.06;
    this.bobAmpX = 0.03;
    this.enableDynamicFov = true;
    this.baseFov = 55.0;
    this.maxFov = 78.0;
    this.fovSpeedThreshold = 18.0; // reach maxFov around run speed
    this.fovSmooth = 10.0;

    this._smoothedCamPos = vec3.clone(vec3.fromValues(0, 40, 70));
    this._smoothedCamTarget = vec3.clone(vec3.fromValues(0, 0, 0));
    this._smoothedFov = this.baseFov;
    this._cameraRigInitialized = false;
  }

  spawnAt(x, y) {
    this.pos.x = Number(x) || 0;
    this.pos.y = Number(y) || 0;
    this._vz = 0;
    this._onGround = false;
    this._groundSnap();
    // Reset gameplay feel state so entering gameplay doesn't inherit old smoothing/velocity.
    this._vel.x = 0;
    this._vel.y = 0;
    this.bobPhase = 0;
    this.camSide = 0;
    this._camSideTarget = 0;
    this._smoothedFov = this.baseFov;
    this._cameraRigInitialized = false;
    this.enabled = true;
  }

  setViewMode(mode) {
    const m = String(mode || '').toLowerCase();
    this.viewMode = (m === 'first') ? 'first' : 'third';
  }

  toggleViewMode() {
    this.viewMode = (this.viewMode === 'first') ? 'third' : 'first';
  }

  toggleCameraSide() {
    // Only meaningful in third person.
    const mag = Math.max(0.0, Math.abs(this.camSide) || 2.0);
    const curSign = Math.sign(this._camSideTarget || this.camSide || 1) || 1;
    this._camSideTarget = -curSign * mag;
  }

  look(deltaX, deltaY) {
    const dx = Number(deltaX) || 0;
    const dy = Number(deltaY) || 0;
    // Tuned for pointermove deltas (pixels).
    const s = 0.0032;
    this.yawRad += dx * s;
    this.pitchRad += -dy * s;
    const lim = Math.PI * 0.49;
    this.pitchRad = Math.max(-lim, Math.min(lim, this.pitchRad));
  }

  _terrainHeightAtFeet() {
    const hz = this.getHeightAtXY ? this.getHeightAtXY(this.pos.x, this.pos.y) : 0;
    if (!Number.isFinite(hz)) return null;
    return hz + (Number(this.standingOffset) || 0);
  }

  _groundSnap() {
    const g = this._terrainHeightAtFeet();
    if (typeof g !== 'number') return;
    this.pos.z = g;
    this._vz = 0;
    this._onGround = true;
  }

  _applyGroundCollision(dt) {
    const t = Math.max(0, Math.min(0.05, Number(dt) || 0));
    const g = this._terrainHeightAtFeet();
    if (typeof g !== 'number') return;

    // If the terrain rose into us (or we just moved uphill), always snap up onto it.
    if (this.pos.z <= g) {
      this.pos.z = g;
      this._vz = 0;
      this._onGround = true;
      return;
    }

    // Stick to ground for small step-downs (feels like walking on terrain, not hovering).
    if (this._onGround) {
      const dz = this.pos.z - g;
      if (dz <= (Number(this.maxSnapDown) || 0)) {
        this.pos.z = g;
        this._vz = 0;
        this._onGround = true;
        return;
      }
      // Big drop: start falling.
      this._onGround = false;
    }

    // Airborne: integrate gravity, then collide with ground.
    this._vz -= (Number(this.gravity) || 0) * t;
    this.pos.z += this._vz * t;
    if (this.pos.z <= g) {
      this.pos.z = g;
      this._vz = 0;
      this._onGround = true;
    }
  }

  tick(dt, camera, keys) {
    if (!this.enabled) return;
    // Use a bounded substep loop instead of clamping dt to 50ms.
    // Clamping dt makes movement feel like "slow motion" when FPS drops under load.
    const dtSec = Math.max(0, Math.min(0.25, Number(dt) || 0));
    if (!dtSec) return;

    // Forward from yaw (XZ plane). We keep movement on the ground plane.
    const f = this._tmpForward;
    f[0] = Math.sin(this.yawRad);
    f[1] = 0;
    f[2] = Math.cos(this.yawRad);

    // Right = forward x up
    const r = this._tmpRight;
    r[0] = f[2]; r[1] = 0; r[2] = -f[0];

    // Input to desired move dir (in world axes: forward/right are derived from yaw).
    let mx = 0;
    let mz = 0;
    if (keys.has('KeyW')) { mx += f[0]; mz += f[2]; }
    if (keys.has('KeyS')) { mx -= f[0]; mz -= f[2]; }
    if (keys.has('KeyD')) { mx += r[0]; mz += r[2]; }
    if (keys.has('KeyA')) { mx -= r[0]; mz -= r[2]; }

    const ml = Math.hypot(mx, mz);
    const run = keys.has('ShiftLeft') || keys.has('ShiftRight');
    const speed = run ? this.runSpeed : this.walkSpeed;
    const hasMove = ml > 1e-6;
    if (hasMove) { mx /= ml; mz /= ml; }

    // Velocity approach (accel/decel), integrated via substeps for stability.
    const targetVx = hasMove ? (mx * speed) : 0.0;
    const targetVy = hasMove ? (mz * speed) : 0.0;
    const k = (hasMove ? this.accel : this.decel);

    let remaining = dtSec;
    const maxStep = 0.05; // 20 FPS physics step
    const maxSubSteps = 8; // simulate up to 0.4s of motion per frame, then drop remainder
    let steps = 0;
    while (remaining > 1e-8 && steps < maxSubSteps) {
      const t = Math.min(maxStep, remaining);
      const a = 1.0 - Math.exp(-k * t);
      this._vel.x += (targetVx - this._vel.x) * a;
      this._vel.y += (targetVy - this._vel.y) * a;

      this.pos.x += this._vel.x * t;
      this.pos.y += this._vel.y * t;
      this._applyGroundCollision(t);

      remaining -= t;
      steps++;
    }

    // Update follow camera:
    // world space mapping: world.x = data.x, world.z = data.y, world.y = data.z
    const tx = this.pos.x;
    const tz = this.pos.y;
    const ty = this.pos.z + this.eyeHeight;

    // Look direction for camera (includes pitch for first-person aim).
    const cp = Math.cos(this.pitchRad);
    const sp = Math.sin(this.pitchRad);
    const cy = Math.cos(this.yawRad);
    const sy = Math.sin(this.yawRad);
    const lookX = sy * cp;
    const lookY = sp;
    const lookZ = cy * cp;

    // Smooth over-shoulder offset for third-person camera (like MC "toggle side").
    {
      const sideTarget = (this.viewMode === 'third') ? this._camSideTarget : 0.0;
      const camDt = Math.min(0.10, dtSec);
      const sideLerp = 1.0 - Math.exp(-10.0 * camDt);
      this.camSide += (sideTarget - this.camSide) * sideLerp;
    }

    if (this.viewMode === 'first') {
      const desiredPos = vec3.fromValues(tx, ty, tz);
      const desiredTarget = vec3.fromValues(
        tx + lookX * 10.0,
        ty + lookY * 10.0,
        tz + lookZ * 10.0,
      );
      const camDt = Math.min(0.10, dtSec);
      this._applyCameraRig(camDt, camera, desiredPos, desiredTarget, /* isThird */ false);
    } else {
      // Over-shoulder: shift camera along "right" vector.
      const sideX = r[0] * this.camSide;
      const sideZ = r[2] * this.camSide;
      const desiredTarget = vec3.fromValues(tx, ty, tz);
      const desiredPos = vec3.fromValues(
        tx - lookX * this.camDist + sideX,
        ty + this.camHeight,
        tz - lookZ * this.camDist + sideZ,
      );
      const camDt = Math.min(0.10, dtSec);
      this._applyCameraRig(camDt, camera, desiredPos, desiredTarget, /* isThird */ true);
    }
  }

  _applyCameraRig(dt, camera, desiredPos, desiredTarget, isThirdPerson) {
    // First frame after spawn/enable: snap smoothing state to desired values to avoid "camera fly-in".
    if (!this._cameraRigInitialized) {
      vec3.copy(this._smoothedCamPos, desiredPos);
      vec3.copy(this._smoothedCamTarget, desiredTarget);
      vec3.copy(camera.position, desiredPos);
      vec3.copy(camera.target, desiredTarget);
      this._smoothedFov = this.baseFov;
      camera.fovDeg = this._smoothedFov;
      this._cameraRigInitialized = true;
      camera.updateMatrices();
      return;
    }

    // 1) Optional camera smoothing (position + lookAt independently).
    if (!this.enableCameraSmoothing) {
      vec3.copy(camera.position, desiredPos);
      vec3.copy(camera.target, desiredTarget);
    } else {
      const ap = 1.0 - Math.exp(-this.cameraSmoothPos * dt);
      const at = 1.0 - Math.exp(-this.cameraSmoothTarget * dt);
      vec3.lerp(this._smoothedCamPos, this._smoothedCamPos, desiredPos, ap);
      vec3.lerp(this._smoothedCamTarget, this._smoothedCamTarget, desiredTarget, at);
      vec3.copy(camera.position, this._smoothedCamPos);
      vec3.copy(camera.target, this._smoothedCamTarget);
    }

    // 2) Bobbing (small offsets) — applied last so it feels like camera inertia.
    if (this.enableBobbing) {
      const spd = Math.hypot(this._vel.x, this._vel.y);
      if (spd > 0.5) {
        // Speed-scaled phase advance.
        this.bobPhase += dt * (this.bobFreq * Math.max(0.5, spd / this.walkSpeed)) * Math.PI * 2.0;
        const ox = Math.sin(this.bobPhase * 0.5) * this.bobAmpX;
        const oy = Math.sin(this.bobPhase) * this.bobAmpY;
        camera.position[0] += ox;
        camera.position[1] += oy;
        // Keep target mostly stable in third-person; in FP it helps "breathing".
        if (!isThirdPerson) {
          camera.target[1] += oy * 0.65;
        }
      } else {
        // Light idle breathing.
        this.bobPhase += dt * 0.7 * Math.PI * 2.0;
        const oy = Math.sin(this.bobPhase) * (this.bobAmpY * 0.25);
        camera.position[1] += oy;
      }
    }

    // 3) Dynamic FOV (speed feeling). Smooth so it doesn't pop.
    if (this.enableDynamicFov) {
      const spd = Math.hypot(this._vel.x, this._vel.y);
      const r = Math.max(0, Math.min(1, spd / Math.max(1e-6, this.fovSpeedThreshold)));
      const targetFov = this.baseFov + (this.maxFov - this.baseFov) * r;
      const af = 1.0 - Math.exp(-this.fovSmooth * dt);
      this._smoothedFov += (targetFov - this._smoothedFov) * af;
      camera.fovDeg = this._smoothedFov;
    } else {
      camera.fovDeg = this.baseFov;
    }

    camera.updateMatrices();
  }
}


