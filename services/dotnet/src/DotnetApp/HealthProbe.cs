namespace DotnetApp;

/// <summary>HTTP probe used by the container HEALTHCHECK, so the runtime image needs no curl.</summary>
public static class HealthProbe
{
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
