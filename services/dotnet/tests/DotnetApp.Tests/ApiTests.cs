using System.Net;
using System.Net.Http.Json;
using System.Text;
using DotnetApp;
using Microsoft.AspNetCore.Mvc.Testing;
using Xunit;

namespace DotnetApp.Tests;

public sealed class ApiTests : IClassFixture<WebApplicationFactory<Program>>
{
    private readonly WebApplicationFactory<Program> _factory;

    public ApiTests(WebApplicationFactory<Program> factory) => _factory = factory;

    // A fresh host per test, so the in-memory store starts empty
    private HttpClient NewClient() => _factory.WithWebHostBuilder(_ => { }).CreateClient();

    [Fact]
    public async Task IndexAndHealthRespond()
    {
        using var client = NewClient();
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/")).StatusCode);

        var health = await client.GetAsync("/health");
        Assert.Equal(HttpStatusCode.OK, health.StatusCode);
        Assert.Contains("UP", await health.Content.ReadAsStringAsync());
    }

    [Fact]
    public async Task SecurityHeadersArePresent()
    {
        using var client = NewClient();
        var response = await client.GetAsync("/health");
        Assert.Equal("nosniff", response.Headers.GetValues("X-Content-Type-Options").Single());
        Assert.Equal("DENY", response.Headers.GetValues("X-Frame-Options").Single());
        Assert.True(response.Headers.Contains("Content-Security-Policy"));
    }

    [Fact]
    public async Task CreateListGetAndDeleteTask()
    {
        using var client = NewClient();

        var created = await client.PostAsJsonAsync("/api/tasks", new { title = "  Write tests  " });
        Assert.Equal(HttpStatusCode.Created, created.StatusCode);
        Assert.Equal("/api/tasks/1", created.Headers.Location?.OriginalString);
        var task = await created.Content.ReadFromJsonAsync<TaskItem>();
        Assert.Equal(new TaskItem(1, "Write tests", false), task);

        await client.PostAsJsonAsync("/api/tasks", new { title = "Second" });
        var list = await client.GetFromJsonAsync<List<TaskItem>>("/api/tasks");
        Assert.Equal(new long[] { 1, 2 }, list!.Select(t => t.Id));

        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/api/tasks/1")).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await client.DeleteAsync("/api/tasks/1")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await client.GetAsync("/api/tasks/1")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await client.DeleteAsync("/api/tasks/1")).StatusCode);
    }

    [Theory]
    [InlineData("{\"title\":\"   \"}")]
    [InlineData("{}")]
    [InlineData("{\"title\":null}")]
    public async Task RejectsInvalidTitles(string body)
    {
        using var client = NewClient();
        var response = await client.PostAsync("/api/tasks", new StringContent(body, Encoding.UTF8, "application/json"));
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
    }

    [Fact]
    public async Task RejectsTooLongTitle()
    {
        using var client = NewClient();
        var response = await client.PostAsJsonAsync("/api/tasks", new { title = new string('x', TaskStore.MaxTitleLength + 1) });
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
    }

    [Fact]
    public async Task HealthProbeReportsStatus()
    {
        using var client = NewClient();
        // Unreachable endpoint -> 1
        Assert.Equal(1, await HealthProbe.RunAsync(new Uri("http://127.0.0.1:1/health")));
        // The test server is in-memory, so only the failure path can be probed over a real socket
        Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/health")).StatusCode);
    }
}
