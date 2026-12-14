using DotnetApp;
using Microsoft.EntityFrameworkCore;

var port = int.TryParse(Environment.GetEnvironmentVariable("PORT"), out var p) && p is > 0 and < 65536 ? p : 8080;

// `dotnet DotnetApp.dll --healthcheck` is used by the Docker HEALTHCHECK
if (args.Contains("--healthcheck"))
{
    return await HealthProbe.RunAsync(HealthProbe.LocalUrl(port));
}

var builder = WebApplication.CreateBuilder(args);
builder.WebHost.ConfigureKestrel(options =>
{
    // Plain HTTP inside the cluster network; TLS ends at the ingress / proxy
    options.ListenAnyIP(port);
    options.AddServerHeader = false;
    options.Limits.MaxRequestBodySize = 10 * 1024;
});
builder.Services.AddShop(builder.Configuration);
builder.Services.AddProblemDetails();

var app = builder.Build();

app.UseExceptionHandler();
app.UseStatusCodePages();
app.Use(async (context, next) =>
{
    var headers = context.Response.Headers;
    headers.XContentTypeOptions = "nosniff";
    headers.XFrameOptions = "DENY";
    headers.ContentSecurityPolicy = "default-src 'none'; frame-ancestors 'none'";
    headers["Referrer-Policy"] = "no-referrer";
    headers.CacheControl = "no-store";
    headers["Cross-Origin-Resource-Policy"] = "same-origin";
    headers["Permissions-Policy"] = "geolocation=(), camera=(), microphone=()";
    await next(context);
});

OrderEndpoints.Map(app);

await Startup.EnsureDatabaseAsync(app.Services, app.Lifetime.ApplicationStopping);
await app.RunAsync();
return 0;
