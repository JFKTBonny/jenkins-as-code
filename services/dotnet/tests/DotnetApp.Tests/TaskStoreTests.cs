using DotnetApp;
using Xunit;

namespace DotnetApp.Tests;

public sealed class TaskStoreTests
{
    [Fact]
    public void CreateAssignsIncreasingIdsAndFindAllIsOrdered()
    {
        var store = new TaskStore();
        var a = store.Create("a");
        var b = store.Create("b");

        Assert.Equal(1, a.Id);
        Assert.Equal(2, b.Id);
        Assert.Equal(new[] { a, b }, store.FindAll());
    }

    [Fact]
    public void DeleteRemovesOnlyExistingTasks()
    {
        var store = new TaskStore();
        var task = store.Create("a");

        Assert.True(store.Delete(task.Id));
        Assert.False(store.Delete(task.Id));
        Assert.Null(store.FindById(task.Id));
    }
}
