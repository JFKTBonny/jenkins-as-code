using DotnetApp;

var port = Environment.GetEnvironmentVariable("PORT") ?? "8080";

// `dotnet DotnetApp.dll --healthcheck` is used by the Docker HEALTHCHECK
if (args.Contains("--healthcheck"))
{
    return await HealthProbe.RunAsync(new Uri($"http://127.0.0.1:{port}/health"));
}

var builder = WebApplication.CreateBuilder(args);
builder.WebHost.UseUrls($"http://0.0.0.0:{port}");
builder.WebHost.ConfigureKestrel(options =>
{
    options.AddServerHeader = false;
    options.Limits.MaxRequestBodySize = 10 * 1024;
});
builder.Services.AddSingleton<TaskStore>();
builder.Services.AddProblemDetails();

var app = builder.Build();

app.UseExceptionHandler();
app.UseStatusCodePages();
app.Use(async (context, next) =>
{
    var headers = context.Response.Headers;
    headers["X-Content-Type-Options"] = "nosniff";
    headers["X-Frame-Options"] = "DENY";
    headers["Content-Security-Policy"] = "default-src 'none'; frame-ancestors 'none'";
    headers["Referrer-Policy"] = "no-referrer";
    headers["Cache-Control"] = "no-store";
    headers["Cross-Origin-Resource-Policy"] = "same-origin";
    headers["Permissions-Policy"] = "geolocation=(), camera=(), microphone=()";
    await next(context);
});

app.MapGet("/", () => Results.Ok(new { service = "dotnet-app", docs = "/api/tasks" }));
app.MapGet("/health", () => Results.Ok(new { status = "UP" }));

var tasks = app.MapGroup("/api/tasks");

tasks.MapGet("/", (TaskStore store) => Results.Ok(store.FindAll()));

tasks.MapGet("/{id:long}", (long id, TaskStore store) =>
    store.FindById(id) is { } task ? Results.Ok(task) : Results.NotFound());

tasks.MapPost("/", (CreateTaskRequest? request, TaskStore store) =>
{
    var title = request?.Title?.Trim() ?? string.Empty;
    if (title.Length == 0 || title.Length > TaskStore.MaxTitleLength)
    {
        return Results.BadRequest(new
        {
            error = $"title is required and must be at most {TaskStore.MaxTitleLength} characters",
        });
    }

    var task = store.Create(title);
    return Results.Created($"/api/tasks/{task.Id}", task);
});

tasks.MapDelete("/{id:long}", (long id, TaskStore store) =>
    store.Delete(id) ? Results.NoContent() : Results.NotFound());

await app.RunAsync();
return 0;

/// <summary>Exposed so WebApplicationFactory&lt;Program&gt; can host the app in tests.</summary>
public partial class Program { }
