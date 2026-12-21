"""Deterministic NOAA solar elevation, lighting regime, and bounded stratified jitter."""

from __future__ import annotations

import math
import random
from datetime import datetime, timezone

from .schemas import LightingRegime, SamplingProfile


def compute_solar_elevation_deg(lat: float, lng: float, at: datetime) -> float:
    """Approximate solar elevation angle in degrees (NOAA formula, +/- ~1 deg across India)."""
    utc = at.astimezone(timezone.utc) if at.tzinfo else at.replace(tzinfo=timezone.utc)
    day_of_year = utc.timetuple().tm_yday
    utc_hours = utc.hour + utc.minute / 60.0 + utc.second / 3600.0
    gamma = (2.0 * math.pi / 365.0) * (day_of_year - 1 + (utc_hours - 12.0) / 24.0)
    eq_time = 229.18 * (
        0.000075
        + 0.001868 * math.cos(gamma)
        - 0.032077 * math.sin(gamma)
        - 0.014615 * math.cos(2.0 * gamma)
        - 0.040849 * math.sin(2.0 * gamma)
    )
    decl = (
        0.006918
        - 0.399912 * math.cos(gamma)
        + 0.070257 * math.sin(gamma)
        - 0.006758 * math.cos(2.0 * gamma)
        + 0.000907 * math.sin(2.0 * gamma)
        - 0.002697 * math.cos(3.0 * gamma)
        + 0.00148 * math.sin(3.0 * gamma)
    )
    true_solar_min = (utc_hours * 60.0 + eq_time + 4.0 * lng) % 1440.0
    hour_angle_deg = true_solar_min / 4.0 - 180.0
    lat_rad = math.radians(lat)
    sin_elev = (
        math.sin(lat_rad) * math.sin(decl)
        + math.cos(lat_rad) * math.cos(decl) * math.cos(math.radians(hour_angle_deg))
    )
    return math.degrees(math.asin(max(-1.0, min(1.0, sin_elev))))


def get_lighting_regime(lat: float, lng: float, at: datetime) -> LightingRegime:
    elev = compute_solar_elevation_deg(lat, lng, at)
    if elev < -4.0:
        return "night_ir"
    if elev < 12.0:
        return "dusk_dawn"
    return "day_clear"


def compute_jittered_delay_s(
    profile: SamplingProfile,
    regime: LightingRegime,
    rng: random.Random | None = None,
    day_base_s: float = 20.0,
    night_base_s: float = 90.0,
    low_power_base_s: float = 120.0,
    min_factor: float = 0.6,
    max_factor: float = 1.4,
) -> float:
    """Bounded uniform jitter in [min_factor, max_factor] * base — defeats evasion & herd spikes."""
    is_night = regime == "night_ir"
    if profile == "rtsp_continuous":
        base = 6.0 if is_night else 3.0
    elif profile == "low_power_monsoon":
        base = 240.0 if is_night else low_power_base_s
    elif profile == "pir_only":
        base = 600.0
    else:
        base = night_base_s if is_night else day_base_s
    u = (rng or random).random()
    return max(1.0, base * (min_factor + (max_factor - min_factor) * u))
