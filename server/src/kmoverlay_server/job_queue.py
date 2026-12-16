"""Scheduling of the work: gates that give a resource to one job at a time,
best priority first, and jobs shared by identical requests."""

import asyncio
import heapq
import itertools
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from functools import partial
from typing import Protocol

# Page text first: it is short and the reader is looking at it.
PRIORITY_TEXT = 0
PRIORITY_VISIBLE = 1
PRIORITY_PREFETCH = 2
DEFAULT_MAX_WAITING = 16


class QueueFullError(RuntimeError):
    """Too many jobs are waiting; the client should try again later."""


class PriorityGate:
    """Lets one job run at a time and, when it ends, starts the waiting job with
    the best (lowest) priority, oldest first.

    Pages on screen thus overtake pages being prepared ahead of the reader.
    """

    def __init__(self, max_waiting: int = DEFAULT_MAX_WAITING) -> None:
        self._max_waiting = max_waiting
        self._busy = False
        self._waiting: list[tuple[int, int, asyncio.Future[None]]] = []
        self._order = itertools.count()

    @asynccontextmanager
    async def turn(self, priority: int) -> AsyncIterator[None]:
        """Waits for the turn of a job and releases it when the block ends.

        Raises:
            QueueFullError: when `max_waiting` jobs are already waiting.
        """
        await self._acquire(priority)
        try:
            yield
        finally:
            self._release()

    @property
    def waiting(self) -> int:
        return sum(1 for _, _, future in self._waiting if not future.done())

    async def _acquire(self, priority: int) -> None:
        if not self._busy and self.waiting == 0:
            self._busy = True
            return
        if self.waiting >= self._max_waiting:
            raise QueueFullError
        future: asyncio.Future[None] = asyncio.get_running_loop().create_future()
        heapq.heappush(self._waiting, (priority, next(self._order), future))
        try:
            await future
        except asyncio.CancelledError:
            if future.done() and not future.cancelled():
                # The turn was handed over just as the job was cancelled: pass it on.
                self._release()
            raise

    def _release(self) -> None:
        while self._waiting:
            _, _, future = heapq.heappop(self._waiting)
            if not future.done():
                # The gate stays busy: the turn goes straight to the next job.
                future.set_result(None)
                return
        self._busy = False


class Client(Protocol):
    """Someone waiting for a job: a request whose reader may go away."""

    async def is_disconnected(self) -> bool: ...


class AbandonedJobError(RuntimeError):
    """Everyone waiting for a job went away, so it stopped early."""


EveryoneLeft = Callable[[], Awaitable[bool]]
"""Tells a job, at its checkpoints, whether nobody waits for it anymore."""


@dataclass(eq=False)
class _SharedJob[Result]:
    clients: list[Client]
    task: asyncio.Task[Result] = field(init=False)

    async def everyone_left(self) -> bool:
        # Clients may join while the others are checked; they stay.
        gone = [client for client in list(self.clients) if await client.is_disconnected()]
        for client in gone:
            self.clients.remove(client)
        return not self.clients


class SharedJobs[Result]:
    """Runs one job per key at a time; an identical request waits for the running one.

    A reader whose connection drops while waiting (and retries) thus does not
    start the same work twice.
    """

    def __init__(self) -> None:
        self._running: dict[str, _SharedJob[Result]] = {}

    async def run(
        self,
        key: str,
        client: Client,
        work: Callable[[EveryoneLeft], Awaitable[Result]],
    ) -> Result:
        """Result of the job for `key`, started with `work` unless it already runs.

        Raises:
            AbandonedJobError: when every client left before the job finished.
        """
        job = self._running.get(key)
        # A finished job may still be listed for a moment; it may have been abandoned.
        if job is None or job.task.done():
            job = _SharedJob[Result]([client])
            job.task = asyncio.ensure_future(work(job.everyone_left))
            job.task.add_done_callback(partial(self._finished, key, job))
            self._running[key] = job
        else:
            job.clients.append(client)
        # A client that gives up does not cancel the job of the others.
        return await asyncio.shield(job.task)

    def _finished(self, key: str, job: _SharedJob[Result], task: asyncio.Task[Result]) -> None:
        if self._running.get(key) is job:
            del self._running[key]
        if not task.cancelled():
            # Read here so a failure nobody awaited is not reported as lost.
            task.exception()
