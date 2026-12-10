using System.Collections.Concurrent;

namespace DotnetApp;

public sealed record TaskItem(long Id, string Title, bool Done);

public sealed record CreateTaskRequest(string? Title);

/// <summary>Thread-safe in-memory store. Swap for a database in a real service.</summary>
public sealed class TaskStore
{
    public const int MaxTitleLength = 200;

    private readonly ConcurrentDictionary<long, TaskItem> _tasks = new();
    private long _nextId;

    public IReadOnlyList<TaskItem> FindAll() => _tasks.Values.OrderBy(t => t.Id).ToList();

    public TaskItem? FindById(long id) => _tasks.TryGetValue(id, out var task) ? task : null;

    public TaskItem Create(string title)
    {
        var task = new TaskItem(Interlocked.Increment(ref _nextId), title, false);
        _tasks[task.Id] = task;
        return task;
    }

    public bool Delete(long id) => _tasks.TryRemove(id, out _);
}
