"""Hard VLM cost circuit breakers (hourly/daily per-camera + global daily spend cap)."""

from __future__ import annotations

import time
from collections import defaultdict, deque


class VlmBudgetGuard:
    """Prevents flapping mounts or storms from burning runaway Vision LLM tokens."""

    def __init__(self, global_daily_spend_cap_usd: float = 10.0):
        self.global_daily_spend_cap_usd = global_daily_spend_cap_usd
        self._hourly_calls: dict[str, deque[float]] = defaultdict(deque)
        self._daily_calls: dict[str, int] = defaultdict(int)
        self._global_spend_usd = 0.0
        self._day_key = self._current_day()

    @staticmethod
    def _current_day() -> str:
        return time.strftime("%Y-%m-%d", time.gmtime())

    def _roll_day_if_needed(self) -> None:
        day = self._current_day()
        if day != self._day_key:
            self._day_key = day
            self._daily_calls.clear()
            self._global_spend_usd = 0.0

    def allow(
        self,
        camera_id: str,
        hourly_limit: int,
        daily_budget: int,
        db_daily_calls: int | None = None,
        now_s: float | None = None,
    ) -> tuple[bool, str | None]:
        self._roll_day_if_needed()
        now = now_s if now_s is not None else time.time()
        if self._global_spend_usd >= self.global_daily_spend_cap_usd:
            return False, "global_daily_vlm_spend_cap_reached"

        dq = self._hourly_calls[camera_id]
        cutoff = now - 3600.0
        while dq and dq[0] < cutoff:
            dq.popleft()
        if len(dq) >= hourly_limit:
            return False, "camera_hourly_vlm_limit_reached"

        used_today = max(self._daily_calls[camera_id], db_daily_calls or 0)
        if used_today >= daily_budget:
            return False, "camera_daily_vlm_budget_reached"
        return True, None

    def record(self, camera_id: str, cost_usd: float, now_s: float | None = None) -> None:
        self._roll_day_if_needed()
        self._hourly_calls[camera_id].append(now_s if now_s is not None else time.time())
        self._daily_calls[camera_id] += 1
        self._global_spend_usd += max(0.0, cost_usd)
