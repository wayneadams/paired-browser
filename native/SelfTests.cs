using System.Buffers.Binary;
using System.Diagnostics;
using System.IO.Pipes;
using System.Text.Json.Nodes;

namespace PairedBrowser.Native;

internal static class SelfTests
{
    internal static async Task RunAsync()
    {
        var checks = 0;
        void Check(bool condition, string name)
        {
            if (!condition) throw new InvalidOperationException($"Self-test failed: {name}");
            checks++;
        }
        async Task Reject<T>(Func<Task> action, string name) where T : Exception
        {
            try { await action(); }
            catch (T) { checks++; return; }
            throw new InvalidOperationException($"Self-test failed: {name} did not reject.");
        }
        using var frames = new MemoryStream();
        var payload = Transport.Utf8.GetBytes("{\"kind\":\"hello\",\"text\":\"\\u263a\"}");
        await Transport.WriteFrameAsync(frames, payload);
        await Transport.WriteFrameAsync(frames, payload);
        frames.Position = 0;
        Check((await Transport.ReadFrameAsync(frames))!.SequenceEqual(payload), "frame round trip");
        Check((await Transport.ReadFrameAsync(frames))!.SequenceEqual(payload), "consecutive frames");
        Check(await Transport.ReadFrameAsync(frames) is null, "clean native EOF");
        await Reject<EndOfStreamException>(() => Transport.ReadFrameAsync(new MemoryStream(new byte[] { 1, 0 })), "partial header");
        await Reject<EndOfStreamException>(() => Transport.ReadFrameAsync(new MemoryStream(new byte[] { 2, 0, 0, 0, 123 })), "partial body");
        await Reject<InvalidDataException>(() => Transport.ReadFrameAsync(new MemoryStream(new byte[4])), "zero length");
        var oversized = new byte[4];
        BinaryPrimitives.WriteUInt32LittleEndian(oversized, Transport.NativeLimit + 1);
        await Reject<InvalidDataException>(() => Transport.ReadFrameAsync(new MemoryStream(oversized)), "oversized header before allocation");
        using var boundary = new MemoryStream();
        await Transport.WriteFrameAsync(boundary, new byte[Transport.NativeLimit]);
        boundary.Position = 0;
        Check((await Transport.ReadFrameAsync(boundary))!.Length == Transport.NativeLimit, "native exact limit");
        await Reject<InvalidDataException>(() => Transport.WriteFrameAsync(Stream.Null, new byte[Transport.NativeLimit + 1]), "native output bound");
        var launch = HostLaunch.Parse(new[] { "chrome-extension://abcdefghijklmnopabcdefghijklmnop/", "--parent-window=4294967297" });
        Check(launch.ParentWindow == "4294967297", "64-bit parent HWND");
        Check(HostLaunch.Parse(new[] { "--parent-window=0", launch.Origin }).ParentWindow == "0", "worker zero HWND");
        var authorized = JsonNode.Parse(Transport.Authorize(Transport.Utf8.GetBytes("{\"native\":{\"parentWindow\":\"fake\"},\"auth\":\"fake\",\"kind\":\"hello\"}"), launch, "test-token"))!;
        Check((string?)authorized["native"]!["parentWindow"] == launch.ParentWindow &&
              (string?)authorized["native"]!["origin"] == launch.Origin && (string?)authorized["auth"] == "test-token", "authoritative identity and authentication");
        await Reject<ArgumentException>(() => Task.FromResult(HostLaunch.Parse(new[] { launch.Origin })), "missing HWND");
        await Reject<ArgumentException>(() => Task.FromResult(HostLaunch.Parse(new[] { "--parent-window=0" })), "missing origin");
        await Reject<ArgumentException>(() => Task.FromResult(HostLaunch.Parse(new[] { launch.Origin, "--parent-window=-1" })), "invalid HWND");
        await Reject<InvalidDataException>(() => Task.FromResult(Transport.Authorize(Transport.Utf8.GetBytes("[]"), launch, "test-token")), "non-object extension message");
        await Reject<System.Text.DecoderFallbackException>(() => Task.FromResult(Transport.Authorize(new byte[] { 255 }, launch, "test-token")), "invalid UTF-8");
        Check(HostSettings.NormalizePipeName(@"\\.\pipe\paired-browser-test") == "paired-browser-test", "full pipe path normalization");
        Check(HostSettings.NormalizePipeName("paired-browser-test") == "paired-browser-test", "bare pipe name");
        await Reject<ArgumentException>(() => Task.FromResult(HostSettings.NormalizePipeName(@"\\remote\pipe\test")), "remote pipe rejected");
        var launchOptions = LaunchEdgeOptions.Parse(new[]
        {
            "--desktop=11111111-1111-1111-1111-111111111111", "--editor-hwnd=123",
            "--profile-directory=Profile 1", "--url=about:blank", "--timeout-ms=5000"
        });
        Check(launchOptions.DesktopId == "11111111-1111-1111-1111-111111111111" &&
              launchOptions.ProfileDirectory == "Profile 1" && launchOptions.TimeoutMs == 5000 &&
              launchOptions.Url == "about:blank", "launch-edge option parsing");
        await Reject<ArgumentException>(() => Task.FromResult(LaunchEdgeOptions.Parse(new[]
            { "--desktop=not-a-guid", "--editor-hwnd=123" })), "launch-edge invalid desktop");
        await Reject<ArgumentException>(() => Task.FromResult(LaunchEdgeOptions.Parse(new[]
            { "--desktop=11111111-1111-1111-1111-111111111111", "--editor-hwnd=123", "--profile-directory=..\\escape" })), "launch-edge profile traversal rejected");
        await Reject<ArgumentException>(() => Task.FromResult(LaunchEdgeOptions.Parse(new[]
            { "--desktop=11111111-1111-1111-1111-111111111111", "--editor-hwnd=123", "--url=javascript:alert(1)" })), "launch-edge URL scheme rejected");
        await Reject<ArgumentException>(() => Task.FromResult(LaunchEdgeOptions.Parse(new[]
            { "--desktop=11111111-1111-1111-1111-111111111111", "--editor-hwnd=123", "--timeout-ms=0" })), "launch-edge timeout bound");
        Check(File.Exists(Launcher.FindEdgeExecutable(null)), "Edge executable discovery");
        var lines = new Transport.LineReader(new MemoryStream(Transport.Utf8.GetBytes("{\"a\":1}\r\n{\"b\":2}\n")));
        Check(Transport.Utf8.GetString((await lines.ReadAsync())!) == "{\"a\":1}", "CRLF broker input");
        Check(Transport.Utf8.GetString((await lines.ReadAsync())!) == "{\"b\":2}", "buffered consecutive lines");
        Check(await lines.ReadAsync() is null, "clean pipe EOF");
        await Reject<EndOfStreamException>(() => new Transport.LineReader(new MemoryStream(payload)).ReadAsync(), "truncated pipe line");
        await Reject<InvalidDataException>(() => new Transport.LineReader(new MemoryStream(new byte[] { 10 })).ReadAsync(), "empty pipe line");
        var largeLine = new byte[Transport.PipeLimit + 1];
        largeLine[^1] = 10;
        Check((await new Transport.LineReader(new MemoryStream(largeLine)).ReadAsync())!.Length == Transport.PipeLimit, "pipe exact 16 MiB limit");
        await Reject<InvalidDataException>(() => new Transport.LineReader(new MemoryStream(new byte[Transport.PipeLimit + 1])).ReadAsync(), "pipe bound before unbounded allocation");

        async Task HostTest(Func<Process, NamedPipeServerStream, Task> test, bool directEdgeLaunch = false,
            string token = "test-token", string? stateDirectory = null)
        {
            var pipeName = $"paired-browser-self-test-{Guid.NewGuid():N}";
            using var pipe = new NamedPipeServerStream(pipeName, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous);
            using var child = StartHost(pipeName, launch, token, directEdgeLaunch, stateDirectory);
            try
            {
                await pipe.WaitForConnectionAsync().WaitAsync(TimeSpan.FromSeconds(10));
                await test(child, pipe).WaitAsync(TimeSpan.FromSeconds(15));
            }
            finally
            {
                if (!child.HasExited) child.Kill(entireProcessTree: true);
                await child.WaitForExitAsync();
            }
        }
        await HostTest(async (child, pipe) =>
        {
            var reader = new Transport.LineReader(pipe);
            await Transport.WriteFrameAsync(child.StandardInput.BaseStream, payload);
            var incoming = JsonNode.Parse((await reader.ReadAsync())!)!;
            Check((string?)incoming["auth"] == "test-token" && (string?)incoming["native"]!["parentWindow"] == launch.ParentWindow,
                "real host injects identity and auth");
            await pipe.WriteAsync(Transport.Utf8.GetBytes("{\"kind\":\"hello.ack\",\"version\":1}\n{\"kind\":\"command\",\"id\":\"unsolicited\"}\n"));
            await pipe.FlushAsync();
            Check((string?)JsonNode.Parse((await Transport.ReadFrameAsync(child.StandardOutput.BaseStream))!)!["kind"] == "hello.ack", "real host reply framing");
            Check((string?)JsonNode.Parse((await Transport.ReadFrameAsync(child.StandardOutput.BaseStream))!)!["id"] == "unsolicited", "unsolicited broker command forwarding");
            await Transport.WriteFrameAsync(child.StandardInput.BaseStream, payload);
            Check((await reader.ReadAsync()) is not null, "persistent host forwards multiple requests");
            pipe.Disconnect();
            await child.WaitForExitAsync();
            Check(child.ExitCode == 0, "clean broker EOF exits with stdin still open");
            Check(await child.StandardError.ReadToEndAsync() == "", "clean host emits no stderr");
        });
        await HostTest(async (child, _) =>
        {
            child.StandardInput.Close();
            await child.WaitForExitAsync();
            Check(child.ExitCode == 0, "clean stdin EOF exits with broker still open");
        });
        await HostTest(async (child, pipe) =>
        {
            await Transport.WriteFrameAsync(child.StandardInput.BaseStream, payload);
            var message = JsonNode.Parse((await new Transport.LineReader(pipe).ReadAsync())!)!;
            Check((string?)message["native"]!["origin"] == launch.Origin, "direct Edge launch arguments without subcommand");
            pipe.Disconnect();
            await child.WaitForExitAsync();
            Check(child.ExitCode == 0, "direct Edge launch lifecycle");
        }, directEdgeLaunch: true);
        await HostTest(async (child, pipe) =>
        {
            var oversizedReply = Transport.Utf8.GetBytes("{\"data\":\"" + new string('x', Transport.NativeLimit) + "\"}\n");
            await pipe.WriteAsync(oversizedReply);
            await pipe.FlushAsync();
            await child.WaitForExitAsync();
            Check(child.ExitCode != 0 && (await child.StandardError.ReadToEndAsync()).Contains("1 MiB"), "real host rejects oversized broker output on stderr");
            Check(await child.StandardOutput.BaseStream.ReadAsync(new byte[1]) == 0, "error does not contaminate binary stdout");
        });
        await HostTest(async (child, _) =>
        {
            await child.StandardInput.BaseStream.WriteAsync(new byte[] { 3, 0 });
            child.StandardInput.Close();
            await child.WaitForExitAsync();
            Check(child.ExitCode != 0 && (await child.StandardError.ReadToEndAsync()).Contains("EndOfStreamException"), "real host truncated frame rejection");
        });
        using (var missingState = StartHost("unused", launch, token: ""))
        {
            try
            {
                await missingState.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(10));
                Check(missingState.ExitCode != 0 && (await missingState.StandardError.ReadToEndAsync()).Contains("Broker state is missing"), "host rejects missing local authentication state");
            }
            finally
            {
                if (!missingState.HasExited) missingState.Kill(entireProcessTree: true);
                await missingState.WaitForExitAsync();
            }
        }
        var stateDirectory = Path.Combine(Path.GetTempPath(), $"paired-browser-self-test-{Guid.NewGuid():N}");
        var brokerDirectory = Path.Combine(stateDirectory, "paired-browser");
        var statePath = Path.Combine(brokerDirectory, "broker.json");
        try
        {
            Directory.CreateDirectory(brokerDirectory);
            await File.WriteAllTextAsync(statePath, "{\"token\":\"state-test-token\"}");
            await HostTest(async (child, pipe) =>
            {
                await Transport.WriteFrameAsync(child.StandardInput.BaseStream, payload);
                var message = JsonNode.Parse((await new Transport.LineReader(pipe).ReadAsync())!)!;
                Check((string?)message["auth"] == "state-test-token", "real host loads token from broker state");
                pipe.Disconnect();
                await child.WaitForExitAsync();
                Check(child.ExitCode == 0, "state-authenticated host clean exit");
            }, token: "", stateDirectory: stateDirectory);
            await File.WriteAllTextAsync(statePath, "{\"token\":null}");
            using var invalidState = StartHost("unused", launch, token: "", stateDirectory: stateDirectory);
            try
            {
                await invalidState.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(10));
                Check(invalidState.ExitCode != 0 && (await invalidState.StandardError.ReadToEndAsync()).Contains("string token"), "invalid state rejects startup before connecting");
            }
            finally
            {
                if (!invalidState.HasExited) invalidState.Kill(entireProcessTree: true);
                await invalidState.WaitForExitAsync();
            }
        }
        finally
        {
            // Delete only these exact test-created paths; never recursively remove a directory.
            if (File.Exists(statePath)) File.Delete(statePath);
            if (Directory.Exists(brokerDirectory)) Directory.Delete(brokerDirectory);
            if (Directory.Exists(stateDirectory)) Directory.Delete(stateDirectory);
        }
        Console.WriteLine($"PASS: {checks} native framing, authentication, launch, pipe, and real host process checks.");
    }

    private static Process StartHost(string pipeName, HostLaunch launch, string token = "test-token",
        bool directEdgeLaunch = false, string? stateDirectory = null)
    {
        var start = new ProcessStartInfo("dotnet")
        {
            UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true
        };
        start.ArgumentList.Add(typeof(Program).Assembly.Location);
        if (!directEdgeLaunch) start.ArgumentList.Add("host");
        start.ArgumentList.Add(launch.Origin);
        start.ArgumentList.Add($"--parent-window={launch.ParentWindow}");
        start.Environment["PAIRED_BROWSER_PIPE"] = @"\\.\pipe\" + pipeName;
        start.Environment["PAIRED_BROWSER_TOKEN"] = token;
        // No state files are created or modified. The absent directory tests fail-closed startup.
        start.Environment["LOCALAPPDATA"] = stateDirectory ?? Path.Combine(Path.GetTempPath(), $"paired-browser-absent-{Guid.NewGuid():N}");
        return Process.Start(start) ?? throw new InvalidOperationException("Could not start test native host.");
    }
}
