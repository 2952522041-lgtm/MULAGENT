#!/usr/bin/env python3
"""
SimFlow Studio — Standardized MuJoCo Closed-Loop Evaluation Harness (§6.2, §6.3, OPT-07)

Features:
- Physics sanity: finite check on qpos/qvel/qacc/qfrc_actuator + MuJoCo BADQPOS/BADQVEL/BADQACC warning deltas
- Optional mjENBL_ENERGY mechanical energy jump detection
- Contact penetration filtering: max(0, -dist) excluding expected wheel-ground contact pairs
- Multi-robot metrics: trajectory RMSE, Laplacian sync error, minimum inter-robot safety margin
- Control metrics: chattering index, L2 effort, settling_time_sec, overshoot_ratio, optional comm delay queue
- Zero-redundancy deferred replay keyframe rendering (constant 4 keyframe renders regardless of step count)
- Streaming MP4 writer (constant memory regardless of rollout duration)
- Atomic write of metrics.json matching SimReportSchema
"""

from __future__ import annotations

import json
import os
import time
from collections import deque
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable, Optional, Set, Tuple

import numpy as np


@dataclass
class SimEvalConfig:
    out_dir: Path
    duration_sec: float = 10.0
    control_hz: float = 50.0
    comm_delay_steps: int = 0
    safe_distance_m: float = 0.03
    fps: int = 30
    render_width: int = 640
    render_height: int = 480
    enable_render: bool = field(default_factory=lambda: os.environ.get("SIMFLOW_RENDER", "1") != "0")
    enable_video: bool = field(default_factory=lambda: os.environ.get("SIMFLOW_VIDEO", "1") != "0")
    seed: Optional[int] = field(
        default_factory=lambda: int(os.environ["SIMFLOW_SEED"]) if os.environ.get("SIMFLOW_SEED", "").lstrip("-").isdigit() else None
    )
    heartbeat_interval_sec: float = field(
        default_factory=lambda: max(0.5, float(os.environ.get("SIMFLOW_HEARTBEAT_SEC", "5.0")))
    )
    enable_live_preview: bool = field(
        default_factory=lambda: os.environ.get("SIMFLOW_LIVE_PREVIEW", "1") != "0"
    )
    expected_ground_geom_pairs: Set[Tuple[int, int]] = field(default_factory=set)
    control_units: str = "N*m"
    # Control & physics health parameters (OPT-07)
    enable_energy_check: bool = True
    max_energy_jump_j: Optional[float] = None
    settling_band_m: float = 0.02
    settling_dwell_sec: float = 0.5


@dataclass
class SnapshotState:
    """Lightweight physics state snapshot (a few KB) for deferred post-loop keyframe rendering."""

    time: float
    qpos: np.ndarray
    qvel: np.ndarray
    mocap_pos: Optional[np.ndarray] = None
    mocap_quat: Optional[np.ndarray] = None


def capture_snapshot_state(model, data) -> SnapshotState:
    has_mocap = getattr(model, "nmocap", 0) > 0
    return SnapshotState(
        time=float(data.time),
        qpos=np.array(data.qpos, dtype=float, copy=True),
        qvel=np.array(data.qvel, dtype=float, copy=True),
        mocap_pos=np.array(data.mocap_pos, dtype=float, copy=True) if has_mocap else None,
        mocap_quat=np.array(data.mocap_quat, dtype=float, copy=True) if has_mocap else None,
    )


def render_snapshot_state(mujoco, model, renderer, replay_data, state: Optional[SnapshotState]) -> Optional[np.ndarray]:
    if renderer is None or state is None:
        return None
    replay_data.time = state.time
    replay_data.qpos[:] = state.qpos
    replay_data.qvel[:] = state.qvel
    if state.mocap_pos is not None and getattr(model, "nmocap", 0) > 0:
        replay_data.mocap_pos[:] = state.mocap_pos
    if state.mocap_quat is not None and getattr(model, "nmocap", 0) > 0:
        replay_data.mocap_quat[:] = state.mocap_quat
    mujoco.mj_forward(model, replay_data)
    renderer.update_scene(replay_data)
    return renderer.render().copy()


def compute_settling_and_overshoot(
    times: list[float],
    err_norms: list[float],
    settling_band_m: float,
    settling_dwell_sec: float,
) -> Tuple[Optional[float], Optional[float]]:
    """
    Computes:
    - settling_time_sec: earliest time t_k where error stays <= settling_band_m for at least
      settling_dwell_sec and remains within band until end of rollout.
    - overshoot_ratio: max(0, (peak_err - initial_err) / max(initial_err, 1e-6)) relative to initial error.
    """
    if not times or not err_norms or len(times) != len(err_norms):
        return None, None

    init_err = float(err_norms[0])
    peak_err = float(max(err_norms))
    overshoot_ratio = max(0.0, (peak_err - init_err) / max(init_err, 1e-6)) if init_err > 1e-6 else 0.0

    # Find the earliest index where all subsequent errors stay <= settling_band_m
    last_outside_idx = -1
    for idx in range(len(err_norms) - 1, -1, -1):
        if err_norms[idx] > settling_band_m:
            last_outside_idx = idx
            break

    first_inside_idx = last_outside_idx + 1
    settling_time_sec: Optional[float] = None
    if first_inside_idx < len(times):
        dwell = float(times[-1]) - float(times[first_inside_idx])
        if dwell + 1e-9 >= settling_dwell_sec:
            settling_time_sec = round(float(times[first_inside_idx]), 4)

    return settling_time_sec, round(float(overshoot_ratio), 5)


class CommDelayBuffer:
    """Fixed-step ring buffer to emulate ESP32/wireless control delay (e.g. 20ms @ 50Hz)."""

    def __init__(self, delay_steps: int, zero_cmd: np.ndarray) -> None:
        self._delay = max(0, int(delay_steps))
        self._buf: deque[np.ndarray] = deque(
            [np.array(zero_cmd, dtype=float) for _ in range(self._delay + 1)],
            maxlen=self._delay + 1,
        )

    def push_and_pop(self, cmd: np.ndarray) -> np.ndarray:
        self._buf.append(np.array(cmd, dtype=float))
        return self._buf[0]


def atomic_write_json(path: Path, payload: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + f".tmp.{os.getpid()}")
    tmp.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    tmp.replace(path)


def atomic_write_png(path: Path, img: np.ndarray) -> bool:
    try:
        import imageio.v2 as imageio

        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(f"{path.stem}.tmp.{os.getpid()}{path.suffix}")
        imageio.imwrite(str(tmp), img)
        tmp.replace(path)
        return True
    except Exception:
        return False


def run_mujoco_evaluation(
    model,
    data,
    controller_fn: Callable[[object, object, float], np.ndarray],
    get_robot_positions_fn: Callable[[object, object], np.ndarray],
    get_ref_positions_fn: Callable[[float], np.ndarray],
    cfg: SimEvalConfig,
    laplacian: Optional[np.ndarray] = None,
) -> dict:
    """
    Executes a MuJoCo rollout and outputs standardized metrics.json, plots, streaming video, and 4 deferred keyframes.
    `get_robot_positions_fn` and `get_ref_positions_fn` return arrays of shape (N_robots, 2 or 3).
    """
    import mujoco

    cfg.out_dir.mkdir(parents=True, exist_ok=True)
    if cfg.seed is not None:
        np.random.seed(cfg.seed % (2**32))
    plots_dir = cfg.out_dir / "plots"
    kf_dir = cfg.out_dir / "keyframes"
    plots_dir.mkdir(parents=True, exist_ok=True)
    kf_dir.mkdir(parents=True, exist_ok=True)

    # Optionally enable mechanical energy computation (mjENBL_ENERGY) for energy jump checks
    energy_enabled = False
    if cfg.enable_energy_check and hasattr(mujoco, "mjtEnableBit") and hasattr(mujoco.mjtEnableBit, "mjENBL_ENERGY"):
        try:
            model.opt.enableflags |= int(mujoco.mjtEnableBit.mjENBL_ENERGY)
            mujoco.mj_forward(model, data)
            energy_enabled = True
        except Exception:
            energy_enabled = False

    renderer = None
    if cfg.enable_render:
        try:
            renderer = mujoco.Renderer(model, height=cfg.render_height, width=cfg.render_width)
        except Exception:
            renderer = None

    dt = float(model.opt.timestep)
    control_period = 1.0 / cfg.control_hz
    next_control_t = 0.0
    delay_buf = CommDelayBuffer(cfg.comm_delay_steps, np.zeros(model.nu, dtype=float))

    warn_idx = {
        "badqpos": int(mujoco.mjtWarning.mjWARN_BADQPOS),
        "badqvel": int(mujoco.mjtWarning.mjWARN_BADQVEL),
        "badqacc": int(mujoco.mjtWarning.mjWARN_BADQACC),
    }
    warn_start = {k: int(data.warning[i].number) for k, i in warn_idx.items()}

    times: list[float] = []
    err_norms: list[float] = []
    sync_errs: list[float] = []
    ctrl_history: list[np.ndarray] = []

    max_penetration = 0.0
    min_pair_dist = float("inf")
    exploded = False
    explode_reason = ""
    t_peak_err = 0.0
    peak_err = -1.0
    t_min_dist = 0.0
    last_time = float(data.time)
    wall_start = time.perf_counter()

    # Track mechanical energy spikes
    prev_energy: Optional[float] = None
    max_energy_jump_j: Optional[float] = 0.0 if energy_enabled else None
    energy_jump_exceeded = False
    if energy_enabled:
        e0 = float(data.energy[0] + data.energy[1])
        if np.isfinite(e0):
            prev_energy = e0

    # Capture lightweight initial state instead of rendering repeatedly inside loop (OPT-07)
    init_state: SnapshotState = capture_snapshot_state(model, data)
    peak_err_state: SnapshotState = init_state
    min_dist_state: SnapshotState = init_state
    pre_anomaly_states: deque[SnapshotState] = deque(maxlen=5)
    pre_anomaly_states.append(init_state)

    motion_window: deque[Tuple[float, np.ndarray, float]] = deque(maxlen=60)
    next_motion_sample_t = 0.0
    step_count = 0
    last_hb_wall = wall_start
    last_hb_sim_time = float(data.time)
    last_frame_captured: Optional[np.ndarray] = None

    # Open streaming MP4 writer so memory stays O(1) regardless of rollout duration (OPT-07)
    video_writer = None
    video_path = cfg.out_dir / "rollout.mp4"
    video_frame_count = 0
    if renderer is not None and cfg.enable_video:
        try:
            import imageio.v2 as imageio

            video_writer = imageio.get_writer(str(video_path), fps=cfg.fps)
        except Exception:
            video_writer = None

    def capture_live_frame() -> Optional[np.ndarray]:
        if renderer is None:
            return None
        renderer.update_scene(data)
        return renderer.render().copy()

    def write_heartbeat(status: str, note: str = "") -> None:
        nonlocal last_hb_wall, last_hb_sim_time, last_frame_captured
        now_wall = time.perf_counter()
        wall_elapsed = now_wall - wall_start
        delta_wall = max(now_wall - last_hb_wall, 1e-6)
        cur_sim_time = float(data.time)
        recent_rtf = (cur_sim_time - last_hb_sim_time) / delta_wall if wall_elapsed > 0.05 else None
        last_hb_wall = now_wall
        last_hb_sim_time = cur_sim_time

        path_len = 0.0
        net_disp = 0.0
        looping_ratio = None
        err_start = None
        err_end = None
        err_mean = None
        err_min = None
        err_trend = "unknown"
        recent_samples = []

        if len(motion_window) >= 2:
            pts = list(motion_window)
            for idx_p in range(1, len(pts)):
                path_len += float(np.mean(np.linalg.norm(pts[idx_p][1] - pts[idx_p - 1][1], axis=-1)))
            net_disp = float(np.mean(np.linalg.norm(pts[-1][1] - pts[0][1], axis=-1)))
            if path_len > 0.05:
                looping_ratio = round(path_len / max(net_disp, 1e-4), 3)

            win_errs = [p[2] for p in pts]
            err_start = round(win_errs[0], 5)
            err_end = round(win_errs[-1], 5)
            err_mean = round(float(np.mean(win_errs)), 5)
            err_min = round(float(np.min(win_errs)), 5)
            if err_start > 1e-6:
                rel_change = (err_end - err_start) / err_start
                if rel_change < -0.05:
                    err_trend = "improving"
                elif rel_change > 0.05:
                    err_trend = "worsening"
                else:
                    err_trend = "stagnant"

            pick_indices = sorted(set(np.linspace(0, len(pts) - 1, num=min(6, len(pts)), dtype=int).tolist()))
            for pidx in pick_indices:
                st, spos, serr = pts[pidx]
                centroid = np.mean(spos, axis=0)
                recent_samples.append({
                    "t": round(st, 3),
                    "centroid": [round(float(v), 4) for v in centroid.tolist()],
                    "err_m": round(serr, 5),
                })

        live_preview_rel = None
        if renderer is not None and cfg.enable_live_preview:
            frame_for_hb = capture_live_frame() if status == "running" else last_frame_captured
            if frame_for_hb is not None:
                last_frame_captured = frame_for_hb
                if atomic_write_png(cfg.out_dir / "live_preview.png", frame_for_hb):
                    live_preview_rel = "live_preview.png"

        warn_cur = {k: int(data.warning[i].number) - warn_start[k] for k, i in warn_idx.items()}
        hb_payload = {
            "status": status,
            "updated_at": round(time.time(), 3),
            "sim_time": round(cur_sim_time, 4),
            "target_duration_sec": cfg.duration_sec,
            "progress_ratio": round(min(1.0, cur_sim_time / max(cfg.duration_sec, 1e-6)), 4),
            "step": step_count,
            "wall_time_sec": round(wall_elapsed, 3),
            "realtime_factor_recent": round(recent_rtf, 4) if recent_rtf is not None else None,
            "window_path_length_m": round(path_len, 4),
            "window_net_displacement_m": round(net_disp, 4),
            "looping_ratio": looping_ratio,
            "recent_error_start_m": err_start,
            "recent_error_end_m": err_end,
            "recent_error_mean_m": err_mean,
            "recent_error_min_m": err_min,
            "error_trend": err_trend,
            "qvel_norm": round(float(np.linalg.norm(data.qvel)), 4) if np.all(np.isfinite(data.qvel)) else None,
            "ctrl_norm": round(float(np.linalg.norm(data.ctrl)), 4) if np.all(np.isfinite(data.ctrl)) else None,
            "max_penetration_m": round(max_penetration, 5),
            "min_pair_dist_m": round(min_pair_dist, 5) if np.isfinite(min_pair_dist) else None,
            "max_energy_jump_j": round(max_energy_jump_j, 4) if max_energy_jump_j is not None else None,
            "warnings": warn_cur,
            "live_preview": live_preview_rel,
            "recent_samples": recent_samples,
            "note": note,
        }
        try:
            atomic_write_json(cfg.out_dir / "heartbeat.json", hb_payload)
        except Exception:
            pass

    write_heartbeat("running", "initialized")

    try:
        while data.time < cfg.duration_sec:
            if data.time + 1e-12 >= next_control_t:
                raw_u = np.asarray(controller_fn(model, data, float(data.time)), dtype=float)
                applied_u = delay_buf.push_and_pop(raw_u)
                data.ctrl[:] = applied_u
                ctrl_history.append(applied_u.copy())
                next_control_t += control_period

            mujoco.mj_step(model, data)
            step_count += 1

            # Physics sanity check (§6.2): finite check + warning counters + clock monotonicity
            warn_now = {k: int(data.warning[i].number) - warn_start[k] for k, i in warn_idx.items()}
            finite_ok = (
                np.all(np.isfinite(data.qpos))
                and np.all(np.isfinite(data.qvel))
                and np.all(np.isfinite(data.qacc))
                and np.all(np.isfinite(data.qfrc_actuator))
            )
            clock_reset = float(data.time) < last_time - 1e-9
            last_time = float(data.time)

            if not finite_ok or any(v > 0 for v in warn_now.values()) or clock_reset:
                exploded = True
                explode_reason = (
                    f"Physics divergence at t={data.time:.3f}s "
                    f"(finite={finite_ok}, clock_reset={clock_reset}, warnings={warn_now})"
                )
                break

            # Mechanical energy spike check (OPT-07)
            if energy_enabled:
                cur_energy = float(data.energy[0] + data.energy[1])
                if np.isfinite(cur_energy):
                    if prev_energy is not None:
                        jump = abs(cur_energy - prev_energy)
                        if max_energy_jump_j is None or jump > max_energy_jump_j:
                            max_energy_jump_j = jump
                        if cfg.max_energy_jump_j is not None and jump > cfg.max_energy_jump_j:
                            energy_jump_exceeded = True
                    prev_energy = cur_energy

            # Contact penetration excluding expected ground pairs
            for c_idx in range(int(data.ncon)):
                con = data.contact[c_idx]
                pair = (min(int(con.geom1), int(con.geom2)), max(int(con.geom1), int(con.geom2)))
                if pair in cfg.expected_ground_geom_pairs:
                    continue
                pen = max(0.0, -float(con.dist))
                if pen > max_penetration:
                    max_penetration = pen

            pos = np.asarray(get_robot_positions_fn(model, data), dtype=float)
            ref = np.asarray(get_ref_positions_fn(float(data.time)), dtype=float)
            diff = pos - ref
            step_err = float(np.sqrt(np.mean(np.sum(diff ** 2, axis=-1))))

            times.append(float(data.time))
            err_norms.append(step_err)

            if laplacian is not None and pos.shape[0] > 1:
                sync_vec = laplacian @ diff
                sync_errs.append(float(np.linalg.norm(sync_vec)))
            else:
                sync_errs.append(0.0)

            # Inter-robot pairwise minimum distance — record lightweight state ONLY (0 render calls here!)
            if pos.shape[0] > 1:
                min_updated = False
                for i in range(pos.shape[0]):
                    for j in range(i + 1, pos.shape[0]):
                        d_ij = float(np.linalg.norm(pos[i] - pos[j]))
                        if d_ij < min_pair_dist:
                            min_pair_dist = d_ij
                            t_min_dist = float(data.time)
                            min_updated = True
                if min_updated:
                    min_dist_state = capture_snapshot_state(model, data)

            # Peak tracking error — record lightweight state ONLY (0 render calls here!)
            if step_err > peak_err:
                peak_err = step_err
                t_peak_err = float(data.time)
                peak_err_state = capture_snapshot_state(model, data)

            # Stream video frames at cfg.fps without holding RGB arrays in memory
            if video_writer is not None and video_frame_count < data.time * cfg.fps:
                frame = capture_live_frame()
                if frame is not None:
                    video_writer.append_data(frame)
                    video_frame_count += 1
                    last_frame_captured = frame

            if float(data.time) + 1e-12 >= next_motion_sample_t:
                motion_window.append((float(data.time), pos.copy(), step_err))
                pre_anomaly_states.append(capture_snapshot_state(model, data))
                next_motion_sample_t = float(data.time) + 0.1

            if time.perf_counter() - last_hb_wall >= cfg.heartbeat_interval_sec:
                write_heartbeat("running")
    finally:
        if video_writer is not None:
            try:
                video_writer.close()
            except Exception:
                pass

    write_heartbeat("exploded" if exploded else "completed", explode_reason)

    wall_time = time.perf_counter() - wall_start
    sim_dur = float(data.time)
    rtf = sim_dur / wall_time if wall_time > 1e-6 else None
    warn_final = {k: int(data.warning[i].number) - warn_start[k] for k, i in warn_idx.items()}

    # Aggregate numeric metrics (null if exploded / uncomputable per §6.2)
    traj_rmse = float(np.sqrt(np.mean(np.square(err_norms)))) if err_norms and not exploded else None
    max_err = float(np.max(err_norms)) if err_norms and not exploded else None
    sync_rmse = float(np.sqrt(np.mean(np.square(sync_errs)))) if sync_errs and not exploded else None
    safety_margin = (min_pair_dist - cfg.safe_distance_m) if np.isfinite(min_pair_dist) else None
    settling_time_sec, overshoot_ratio = (
        compute_settling_and_overshoot(times, err_norms, cfg.settling_band_m, cfg.settling_dwell_sec)
        if not exploded
        else (None, None)
    )

    if len(ctrl_history) >= 2 and not exploded:
        u_arr = np.stack(ctrl_history, axis=0)
        chattering = float(np.mean(np.sum(np.abs(np.diff(u_arr, axis=0)), axis=-1)))
        effort_l2 = float(np.sqrt(np.mean(np.sum(u_arr ** 2, axis=-1))))
    else:
        chattering = None
        effort_l2 = None

    # Deferred replay rendering: constant 4 keyframe renders (init, peak_err, min_dist, final/pre_anomaly)
    video_rel: Optional[str] = "rollout.mp4" if (video_frame_count > 0 and video_path.exists()) else None
    keyframe_rels: list[str] = []
    if renderer is not None:
        try:
            import imageio.v2 as imageio

            replay_data = mujoco.MjData(model)
            final_state = capture_snapshot_state(model, data) if not exploded else (pre_anomaly_states[0] if pre_anomaly_states else init_state)
            kf_specs = [
                ("01_init.png", init_state),
                (f"02_peak_error_t{t_peak_err:.2f}s.png", peak_err_state),
                (f"03_min_dist_t{t_min_dist:.2f}s.png", min_dist_state),
                ("04_final_or_pre_anomaly.png", final_state),
            ]
            for fname, snap_state in kf_specs:
                img = render_snapshot_state(mujoco, model, renderer, replay_data, snap_state)
                if img is not None:
                    imageio.imwrite(str(kf_dir / fname), img)
                    keyframe_rels.append(f"keyframes/{fname}")
        except Exception:
            pass

    # Save summary error & control plot
    plot_rels: list[str] = []
    try:
        import matplotlib

        matplotlib.use("Agg")
        import matplotlib.pyplot as plt

        if times:
            fig, (ax1, ax2) = plt.subplots(2, 1, figsize=(8, 5), sharex=False)
            ax1.plot(times, err_norms, label="Trajectory Error (m)")
            ax1.axhline(cfg.settling_band_m, color="gray", linestyle="--", alpha=0.6, label=f"Settling Band ({cfg.settling_band_m}m)")
            ax1.set_ylabel("Error (m)")
            ax1.legend()
            ax1.grid(True, alpha=0.3)

            if ctrl_history:
                u_norm = [float(np.linalg.norm(u)) for u in ctrl_history]
                ax2.plot(np.arange(len(u_norm)) * control_period, u_norm, label=f"||u|| ({cfg.control_units})")
                ax2.set_xlabel("Time (s)")
                ax2.set_ylabel("Control Norm")
                ax2.legend()
                ax2.grid(True, alpha=0.3)

            fig.tight_layout()
            plot_path = plots_dir / "eval_summary.png"
            fig.savefig(str(plot_path), dpi=120)
            plt.close(fig)
            plot_rels.append("plots/eval_summary.png")
    except Exception:
        pass

    checks = [
        {"name": "physics_finite", "passed": not exploded, "detail": explode_reason or "Finite & warning-free"},
        {
            "name": "safety_distance",
            "passed": safety_margin is None or safety_margin >= 0.0,
            "detail": f"min_safety_margin_m={safety_margin}",
        },
    ]
    if energy_enabled:
        checks.append({
            "name": "energy_stability",
            "passed": not energy_jump_exceeded,
            "detail": f"max_energy_jump_j={round(max_energy_jump_j, 4) if max_energy_jump_j is not None else None}",
        })

    report = {
        "status": "completed" if not exploded else "error",
        "exploded": exploded,
        "sim_duration_sec": sim_dur,
        "wall_time_sec": round(wall_time, 4),
        "realtime_factor": round(rtf, 3) if rtf is not None else None,
        "metrics": {
            "traj_rmse_m": traj_rmse,
            "max_tracking_error_m": max_err,
            "sync_error_rmse": sync_rmse,
            "min_safety_margin_m": safety_margin,
            "max_penetration_m": max_penetration,
            "chattering_index": chattering,
            "control_effort_l2": effort_l2,
            "settling_time_sec": settling_time_sec,
            "overshoot_ratio": overshoot_ratio,
            "max_energy_jump_j": round(max_energy_jump_j, 5) if max_energy_jump_j is not None and not exploded else None,
        },
        "warnings": warn_final,
        "checks": checks,
        "artifacts": {
            "video": video_rel,
            "plots": plot_rels,
            "keyframes": keyframe_rels,
        },
        "diagnostics": explode_reason
        or (
            f"Completed {sim_dur:.2f}s @ dt={dt}s, ctrl={cfg.control_hz}Hz (delay={cfg.comm_delay_steps} steps). "
            f"RMSE={traj_rmse}, peak_err={peak_err:.5f}m @ t={t_peak_err:.2f}s, "
            f"settling={settling_time_sec}s, overshoot={overshoot_ratio}."
        ),
    }

    atomic_write_json(cfg.out_dir / "metrics.json", report)
    return report
