using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.Text.RegularExpressions;
using Microsoft.Win32;

namespace PairedBrowser.Native;

internal sealed record LaunchEdgeOptions(string DesktopId, string EditorHwnd, string? ProfileDirectory,
    string Url, int TimeoutMs, string? EdgePath)
{
    private static readonly Regex ProfilePattern = new(@"^[A-Za-z0-9][A-Za-z0-9 ._-]{0,99}$", RegexOptions.CultureInvariant);

    internal static LaunchEdgeOptions Parse(IReadOnlyList<string> arguments)
    {
        var values = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var argument in arguments)
        {
            var separator = argument.IndexOf('=');
            if (!argument.StartsWith("--", StringComparison.Ordinal) || separator < 3)
                throw new ArgumentException($"Unrecognized launch-edge argument: {argument}");
            var key = argument[2..separator];
            var value = argument[(separator + 1)..];
            if (!values.TryAdd(key, value))
                throw new ArgumentException($"Duplicate launch-edge argument: --{key}");
        }

        string Required(string key) => values.TryGetValue(key, out var value) && !string.IsNullOrWhiteSpace(value)
            ? value
            : throw new ArgumentException($"launch-edge requires --{key}=<value>.");

        if (!Guid.TryParse(Required("desktop"), out var desktop) || desktop == Guid.Empty)
            throw new ArgumentException("--desktop must be a nonempty virtual desktop GUID.");
        var editor = Required("editor-hwnd");
        _ = Discovery.ParseHwnd(editor);

        string? profile = null;
        if (values.TryGetValue("profile-directory", out var profileValue))
        {
            if (!ProfilePattern.IsMatch(profileValue) || profileValue is "." or "..")
                throw new ArgumentException("--profile-directory must be an Edge profile directory name such as Default or Profile 1.");
            profile = profileValue;
        }

        var url = values.TryGetValue("url", out var urlValue) ? urlValue : "about:blank";
        if (url.Length > 4096 || url.Any(char.IsControl))
            throw new ArgumentException("--url is too long or contains control characters.");
        if (url != "about:blank")
        {
            if (!Uri.TryCreate(url, UriKind.Absolute, out var uri) ||
                uri.Scheme is not ("http" or "https" or "file"))
                throw new ArgumentException("--url must be about:blank, HTTP(S), or file.");
        }

        var timeout = 20000;
        if (values.TryGetValue("timeout-ms", out var timeoutValue))
        {
            if (!int.TryParse(timeoutValue, NumberStyles.None, CultureInfo.InvariantCulture, out timeout) ||
                timeout < 1000 || timeout > 60000)
                throw new ArgumentException("--timeout-ms must be an integer from 1000 to 60000.");
        }

        var edge = values.TryGetValue("edge", out var edgeValue) ? edgeValue : null;
        if (edge is not null && (!File.Exists(edge) || !Path.IsPathFullyQualified(edge)))
            throw new ArgumentException("--edge must be an absolute path to an existing executable.");
        if (edge is not null) edge = Path.GetFullPath(edge);

        foreach (var key in values.Keys)
            if (key is not ("desktop" or "editor-hwnd" or "profile-directory" or "url" or "timeout-ms" or "edge"))
                throw new ArgumentException($"Unrecognized launch-edge argument: --{key}");

        return new LaunchEdgeOptions(desktop.ToString("D"), editor, profile, url, timeout, edge);
    }
}

internal sealed record LaunchError(string Code, string Message, object? Details);

internal sealed record LaunchEdgeResult(int Version, bool Ok, bool Launched, WindowInfo? Window,
    string DesktopId, bool DesktopMatched, bool EditorDesktopActive, string? ProfileDirectory,
    string Url, LaunchError? Error)
{
    internal static LaunchEdgeResult Success(WindowInfo window, LaunchEdgeOptions options) =>
        new(1, true, true, window, options.DesktopId, true, true, options.ProfileDirectory, options.Url, null);

    internal static LaunchEdgeResult Failure(string code, string message, LaunchEdgeOptions options,
        bool editorDesktopActive, object? details = null) =>
        new(1, false, false, null, options.DesktopId, false, editorDesktopActive,
            options.ProfileDirectory, options.Url, new LaunchError(code, message, details));
}

internal static class Launcher
{
    internal static LaunchEdgeResult Launch(LaunchEdgeOptions options)
    {
        var windows = Discovery.GetWindows();
        var editor = windows.FirstOrDefault(w => w.Hwnd == options.EditorHwnd &&
            w.Process.Equals("Code", StringComparison.OrdinalIgnoreCase) && !string.IsNullOrWhiteSpace(w.StartTime));
        if (editor is null)
            return LaunchEdgeResult.Failure("EDITOR_MISSING",
                "The requested VS Code editor window is no longer present.", options, false);
        if (!editor.DesktopId.Equals(options.DesktopId, StringComparison.OrdinalIgnoreCase))
            return LaunchEdgeResult.Failure("EDITOR_DESKTOP_CHANGED",
                "The VS Code editor moved to a different desktop before launch.", options, false,
                new { editorHwnd = editor.Hwnd, editorDesktopId = editor.DesktopId });

        bool editorDesktopActive;
        try { editorDesktopActive = Discovery.IsWindowOnCurrentVirtualDesktop(editor.Hwnd); }
        catch (Exception error)
        {
            return LaunchEdgeResult.Failure("DESKTOP_QUERY_FAILED",
                "Could not determine whether the VS Code desktop is active.", options, false,
                new { reason = error.Message });
        }
        if (!editorDesktopActive)
            return LaunchEdgeResult.Failure("EDITOR_DESKTOP_NOT_ACTIVE",
                "The VS Code desktop is not the active Windows desktop. Activate that desktop and retry; Paired Browser does not switch desktops.",
                options, false, new { editorHwnd = editor.Hwnd, desktopId = options.DesktopId });

        var existing = windows.Where(w => IsEdge(w) && w.DesktopId == options.DesktopId).ToList();
        if (existing.Count > 0)
            return LaunchEdgeResult.Failure("EDGE_ALREADY_PRESENT",
                "An Edge window already exists on the VS Code desktop. No additional window was launched.", options, true,
                new { windows = existing.Select(Describe) });

        string edgePath;
        try { edgePath = FindEdgeExecutable(options.EdgePath); }
        catch (Exception error)
        {
            return LaunchEdgeResult.Failure("EDGE_NOT_FOUND", error.Message, options, true);
        }

        var before = windows.Where(IsEdge).Select(w => w.Hwnd).ToHashSet(StringComparer.Ordinal);
        var stderr = new ConcurrentQueue<string>();
        try
        {
            var start = new ProcessStartInfo(edgePath)
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            };
            start.ArgumentList.Add("--new-window");
            start.ArgumentList.Add("--no-first-run");
            start.ArgumentList.Add("--no-default-browser-check");
            if (options.ProfileDirectory is not null)
                start.ArgumentList.Add($"--profile-directory={options.ProfileDirectory}");
            start.ArgumentList.Add(options.Url);
            using var process = Process.Start(start) ?? throw new InvalidOperationException("Edge did not start.");
            process.StandardInput.Close();
            process.OutputDataReceived += (_, _) => { };
            process.ErrorDataReceived += (_, line) =>
            {
                if (!string.IsNullOrWhiteSpace(line.Data) && stderr.Count < 20) stderr.Enqueue(line.Data);
            };
            process.BeginOutputReadLine();
            process.BeginErrorReadLine();
        }
        catch (Exception error)
        {
            return LaunchEdgeResult.Failure("EDGE_LAUNCH_FAILED",
                "Could not start Edge.", options, true, new { reason = error.Message });
        }

        var deadline = Environment.TickCount64 + options.TimeoutMs;
        var freshElsewhere = new List<WindowInfo>();
        var details = stderr.ToArray();
        while (Environment.TickCount64 < deadline)
        {
            Thread.Sleep(150);
            List<WindowInfo> now;
            try { now = Discovery.GetWindows(); }
            catch (Exception error)
            {
                details = stderr.ToArray();
                return LaunchEdgeResult.Failure("WINDOW_DISCOVERY_FAILED",
                    "Edge was launched but native window discovery stopped working.", options, true,
                    new { reason = error.Message, stderr = details });
            }
            var fresh = now.Where(w => IsEdge(w) && !before.Contains(w.Hwnd)).ToList();
            freshElsewhere = fresh.Where(w => w.DesktopId != options.DesktopId).ToList();
            var onTarget = fresh.Where(w => w.DesktopId == options.DesktopId).ToList();
            if (onTarget.Count == 1)
                return LaunchEdgeResult.Success(onTarget[0], options);
            if (onTarget.Count > 1)
            {
                var matching = onTarget.Where(w => TitleLooksLikeLaunch(w.Title, options.Url)).ToList();
                if (matching.Count == 1)
                    return LaunchEdgeResult.Success(matching[0], options);
                return LaunchEdgeResult.Failure("EDGE_LAUNCH_AMBIGUOUS",
                    "Edge created multiple new windows on the VS Code desktop; the launched window could not be identified uniquely.",
                    options, true, new { windows = onTarget.Select(Describe), stderr = stderr.ToArray() });
            }
        }

        if (freshElsewhere.Count > 0)
            return LaunchEdgeResult.Failure("EDGE_DESKTOP_MISMATCH",
                "The new Edge window did not appear on the VS Code desktop. Windows placed it on another desktop and Paired Browser does not move windows across desktops.",
                options, true, new { windows = freshElsewhere.Select(Describe), stderr = stderr.ToArray() });
        return LaunchEdgeResult.Failure("EDGE_LAUNCH_TIMEOUT",
            "Edge did not create a discoverable browser window before the timeout.", options, true,
            new { timeoutMs = options.TimeoutMs, stderr = stderr.ToArray() });
    }

    private static bool IsEdge(WindowInfo window) =>
        window.Process.Equals("msedge", StringComparison.OrdinalIgnoreCase) &&
        !string.IsNullOrWhiteSpace(window.Title) && !string.IsNullOrWhiteSpace(window.StartTime) &&
        window.DesktopHresult == 0 && window.DesktopId != Guid.Empty.ToString("D");

    private static bool TitleLooksLikeLaunch(string title, string url)
    {
        if (url == "about:blank") return title.StartsWith("about:blank", StringComparison.OrdinalIgnoreCase);
        return Uri.TryCreate(url, UriKind.Absolute, out var uri) &&
            title.Contains(uri.Host, StringComparison.OrdinalIgnoreCase);
    }

    private static object Describe(WindowInfo window) => new
    {
        hwnd = window.Hwnd, pid = window.Pid, title = window.Title, desktopId = window.DesktopId,
        cloaked = window.Cloaked, iconic = window.Iconic
    };

    internal static string FindEdgeExecutable(string? requested)
    {
        if (requested is not null) return requested;
        var configured = Environment.GetEnvironmentVariable("PAIRED_BROWSER_EDGE_EXE");
        if (!string.IsNullOrWhiteSpace(configured))
        {
            if (!File.Exists(configured)) throw new InvalidOperationException("PAIRED_BROWSER_EDGE_EXE does not exist.");
            return configured;
        }
        foreach (var key in new[]
                 {
                     @"HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\msedge.exe",
                     @"HKCU\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\msedge.exe"
                 })
        {
            try
            {
                if (Registry.GetValue(key, "", null) is string value && File.Exists(value)) return value;
            }
            catch { /* Registry access is best effort; known paths remain. */ }
        }
        var candidates = new[]
        {
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86),
                "Microsoft", "Edge", "Application", "msedge.exe"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
                "Microsoft", "Edge", "Application", "msedge.exe"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "Microsoft", "Edge", "Application", "msedge.exe")
        };
        return candidates.FirstOrDefault(File.Exists) ??
            throw new InvalidOperationException("Microsoft Edge was not found. Install Edge or set PAIRED_BROWSER_EDGE_EXE.");
    }
}
