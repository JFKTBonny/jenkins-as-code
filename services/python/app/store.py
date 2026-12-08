"""Thread-safe in-memory task store. Swap for a database in a real service."""

import threading
from dataclasses import asdict, dataclass

MAX_TITLE_LENGTH = 200


@dataclass(frozen=True)
class Task:
    id: int
    title: str
    done: bool = False

    def to_dict(self) -> dict:
        return asdict(self)


class TaskStore:
    def __init__(self) -> None:
        self._tasks: dict[int, Task] = {}
        self._next_id = 1
        self._lock = threading.Lock()

    def find_all(self) -> list[Task]:
        with self._lock:
            return sorted(self._tasks.values(), key=lambda t: t.id)

    def find_by_id(self, task_id: int) -> Task | None:
        with self._lock:
            return self._tasks.get(task_id)

    def create(self, title: str) -> Task:
        with self._lock:
            task = Task(id=self._next_id, title=title)
            self._tasks[task.id] = task
            self._next_id += 1
            return task

    def delete(self, task_id: int) -> bool:
        with self._lock:
            return self._tasks.pop(task_id, None) is not None
