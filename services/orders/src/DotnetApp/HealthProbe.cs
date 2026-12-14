namespace DotnetApp;

/// <summary>HTTP probe used by the container HEALTHCHECK, so the runtime image needs no curl.</summary>
public static class HealthProbe
{
    /// <summary>The loopback health URL. Plain HTTP on purpose: it never leaves the container.</summary>
    public static Uri LocalUrl(int port) => new UriBuilder(Uri.UriSchemeHttp, "127.0.0.1", port, "health").Uri;

    public static async Task<int> RunAsync(Uri url)
    {
        try
        {
            using var client = new HttpClient { Timeout = TimeSpan.FromSeconds(2) };
            using var response = await client.GetAsync(url).ConfigureAwait(false);
            return response.IsSuccessStatusCode ? 0 : 1;
        }
        catch (HttpRequestException)
        {
            return 1;
        }
        catch (TaskCanceledException)
        {
            return 1;
        }
    }
}
