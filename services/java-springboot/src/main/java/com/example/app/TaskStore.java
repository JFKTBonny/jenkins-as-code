package com.example.app;

import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicLong;
import org.springframework.stereotype.Component;

/** Thread-safe in-memory store. Swap for a database repository in a real service. */
@Component
public class TaskStore {

    private final Map<Long, Task> tasks = new ConcurrentHashMap<>();
    private final AtomicLong nextId = new AtomicLong(1);

    public List<Task> findAll() {
        return tasks.values().stream().sorted(Comparator.comparingLong(Task::id)).toList();
    }

    public Optional<Task> findById(long id) {
        return Optional.ofNullable(tasks.get(id));
    }

    public Task create(String title) {
        Task task = new Task(nextId.getAndIncrement(), title, false);
        tasks.put(task.id(), task);
        return task;
    }

    public boolean delete(long id) {
        return tasks.remove(id) != null;
    }
}
