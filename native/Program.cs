using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace PairedBrowser.Native;

internal static class Program
{
    internal static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase
    };

    private static readonly JsonSerializerOptions LaunchJsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull
    };

    public static async Task<int> Main(string[] args)
    {
        try
        {
            if (args.Length > 0 && args[0] == "extension-reload")
            {
                var result = ExtensionReload.Run(args.Skip(1).ToArray());
                Console.WriteLine(JsonSerializer.Serialize(result, JsonOptions));
                return 0;
            }
            if (args.Length == 1 && args[0] == "discover")
            {
                Console.WriteLine(JsonSerializer.Serialize(new { version = 1, windows = Discovery.GetWindows() }, JsonOptions));
                return 0;
            }
            if (args.Length > 0 && args[0] == "launch-edge")
            {
                var options = LaunchEdgeOptions.Parse(args.Skip(1).ToArray());
                var launched = Launcher.Launch(options);
                Console.WriteLine(JsonSerializer.Serialize(launched, LaunchJsonOptions));
                return 0;
            }
            if (args.Length == 1 && args[0] == "self-test")
            {
                await SelfTests.RunAsync();
                return 0;
            }
            if (args.Length == 1 && args[0] == "foreground-editor")
            {
                Console.WriteLine(JsonSerializer.Serialize(new { version = 1, window = Discovery.GetForegroundEditor() }, JsonOptions));
                return 0;
            }
            // Native messaging manifests cannot supply a subcommand. Edge launches the
            // executable with its extension origin first; explicit host mode is also useful.
            if (args.Length > 0 && (args[0] == "host" || args[0].StartsWith("chrome-extension://", StringComparison.Ordinal)))
            {
                var launch = HostLaunch.Parse(args[0] == "host" ? args.Skip(1) : args);
                var settings = HostSettings.Load();
                await Transport.RunHostAsync(Console.OpenStandardInput(), Console.OpenStandardOutput(), launch, settings);
                return 0;
            }
            throw new ArgumentException("Usage: PairedBrowser.Native discover | launch-edge --desktop=<guid> --editor-hwnd=<hwnd> [--profile-directory=<name>] [--url=<url>] [--timeout-ms=<ms>] | self-test | host chrome-extension://<id>/ --parent-window=<decimal>");
        }
        catch (Exception exception)
        {
            Console.Error.WriteLine($"PairedBrowser.Native: {exception.GetType().Name}: {exception.Message}");
            return 1;
        }
    }
}

internal sealed record HostLaunch(string ParentWindow, string Origin)
{
    internal static HostLaunch Parse(IEnumerable<string> arguments)
    {
        string? parent = null;
        string? origin = null;
        foreach (var argument in arguments)
        {
            if (argument.StartsWith("--parent-window=", StringComparison.Ordinal))
            {
                if (parent is not null || !ulong.TryParse(argument[16..], NumberStyles.None, CultureInfo.InvariantCulture, out var hwnd))
                    throw new ArgumentException("Missing, duplicate, or invalid parent window HWND.");
                parent = hwnd.ToString(CultureInfo.InvariantCulture);
            }
            else if (Uri.TryCreate(argument, UriKind.Absolute, out var uri) && uri.Scheme == "chrome-extension" &&
                     !string.IsNullOrEmpty(uri.Host) && uri.AbsolutePath == "/" && uri.Query == "" && uri.Fragment == "" && uri.UserInfo == "")
            {
                if (origin is not null)
                    throw new ArgumentException("Duplicate native host origin.");
                origin = argument;
            }
            else
            {
                throw new ArgumentException("Unrecognized native host launch argument.");
            }
        }
        return new HostLaunch(parent ?? throw new ArgumentException("Edge parent window argument is required."),
            origin ?? throw new ArgumentException("Edge extension origin argument is required."));
    }
}

internal sealed record HostSettings(string PipeName, string Token)
{
    internal static HostSettings Load()
    {
        var pipe = Environment.GetEnvironmentVariable("PAIRED_BROWSER_PIPE");
        var token = Environment.GetEnvironmentVariable("PAIRED_BROWSER_TOKEN");
        if (string.IsNullOrWhiteSpace(token))
        {
            var local = Environment.GetEnvironmentVariable("LOCALAPPDATA") ??
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            if (string.IsNullOrWhiteSpace(local))
                throw new InvalidOperationException("LOCALAPPDATA is unavailable and PAIRED_BROWSER_TOKEN is unset.");
            var path = Path.Combine(local, "paired-browser", "broker.json");
            var info = new FileInfo(path);
            if (!info.Exists || info.Length > 65536)
                throw new InvalidOperationException("Broker state is missing or exceeds 64 KiB; start the broker first.");
            using var document = JsonDocument.Parse(File.ReadAllText(path));
            if (document.RootElement.ValueKind != JsonValueKind.Object ||
                !document.RootElement.TryGetProperty("token", out var value) || value.ValueKind != JsonValueKind.String)
                throw new InvalidOperationException("Broker state must contain a string token.");
            token = value.GetString();
            if (pipe is null && document.RootElement.TryGetProperty("pipe", out var statePipe) && statePipe.ValueKind == JsonValueKind.String)
                pipe = statePipe.GetString();
        }
        if (string.IsNullOrWhiteSpace(token))
            throw new InvalidOperationException("Broker authentication token is absent.");
        var user = System.Text.RegularExpressions.Regex.Replace(Environment.UserName, "[^a-zA-Z0-9_-]", "_");
        return new HostSettings(NormalizePipeName(pipe ?? $"paired-browser-{user}"), token);
    }

    internal static string NormalizePipeName(string pipe)
    {
        const string prefix = @"\\.\pipe\";
        if (pipe.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
            pipe = pipe[prefix.Length..];
        if (string.IsNullOrWhiteSpace(pipe) || pipe.Contains('\\') || pipe.Contains('/') || pipe.Contains(':') || pipe.Any(char.IsControl))
            throw new ArgumentException("PAIRED_BROWSER_PIPE must be a local pipe name or \\\\.\\pipe\\<name>.");
        return pipe;
    }
}
