using System.Buffers.Binary;
using System.IO.Pipes;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace PairedBrowser.Native;

internal static class Transport
{
    internal const int NativeLimit = 1024 * 1024;
    internal const int PipeLimit = 16 * 1024 * 1024;
    internal static readonly UTF8Encoding Utf8 = new(false, true);

    internal static async Task RunHostAsync(Stream input, Stream output, HostLaunch launch, HostSettings settings)
    {
        using var pipe = new NamedPipeClientStream(".", settings.PipeName, PipeDirection.InOut, PipeOptions.Asynchronous);
        await pipe.ConnectAsync(10000);
        using var cancellation = new CancellationTokenSource();
        var upload = UploadAsync(input, pipe, launch, settings.Token, cancellation.Token);
        var download = DownloadAsync(pipe, output, cancellation.Token);
        var first = await Task.WhenAny(upload, download);
        try { await first; }
        finally
        {
            await cancellation.CancelAsync();
            pipe.Dispose();
            // Windows standard-input reads may not support cancellation. Never wait for one
            // after broker EOF; process exit releases it. Observe any later task fault.
            var pending = ReferenceEquals(first, upload) ? download : upload;
            _ = pending.ContinueWith(task => { _ = task.Exception; }, CancellationToken.None,
                TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
        }
    }

    private static async Task UploadAsync(Stream input, Stream pipe, HostLaunch launch, string token, CancellationToken cancellation)
    {
        while (await ReadFrameAsync(input, cancellation) is { } frame)
        {
            var json = Authorize(frame, launch, token);
            await pipe.WriteAsync(json, cancellation);
            await pipe.WriteAsync(new byte[] { 10 }, cancellation);
            await pipe.FlushAsync(cancellation);
        }
    }

    private static async Task DownloadAsync(Stream pipe, Stream output, CancellationToken cancellation)
    {
        var reader = new LineReader(pipe);
        while (await reader.ReadAsync(cancellation) is { } line)
        {
            if (line.Length > NativeLimit)
                throw new InvalidDataException("Broker message exceeds 1 MiB native output limit; use extension chunking.");
            using var document = JsonDocument.Parse(Utf8.GetString(line));
            if (document.RootElement.ValueKind != JsonValueKind.Object)
                throw new InvalidDataException("Broker message must be a JSON object.");
            await WriteFrameAsync(output, line, cancellation);
        }
    }

    internal static byte[] Authorize(byte[] frame, HostLaunch launch, string token)
    {
        var message = JsonNode.Parse(Utf8.GetString(frame)) as JsonObject ??
            throw new InvalidDataException("Extension message must be a JSON object.");
        message["native"] = new JsonObject { ["parentWindow"] = launch.ParentWindow, ["origin"] = launch.Origin };
        message["auth"] = token;
        var json = Utf8.GetBytes(message.ToJsonString());
        if (json.Length > PipeLimit)
            throw new InvalidDataException("Authenticated message exceeds 16 MiB pipe line limit.");
        return json;
    }

    internal static async Task<byte[]?> ReadFrameAsync(Stream stream, CancellationToken cancellation = default)
    {
        var header = new byte[4];
        if (await stream.ReadAsync(header.AsMemory(0, 1), cancellation) == 0)
            return null;
        await stream.ReadExactlyAsync(header.AsMemory(1), cancellation);
        var size = BinaryPrimitives.ReadUInt32LittleEndian(header);
        if (size == 0 || size > NativeLimit)
            throw new InvalidDataException("Native message length must be 1 byte through 1 MiB.");
        var frame = new byte[(int)size];
        await stream.ReadExactlyAsync(frame, cancellation);
        return frame;
    }

    internal static async Task WriteFrameAsync(Stream stream, byte[] frame, CancellationToken cancellation = default)
    {
        if (frame.Length == 0 || frame.Length > NativeLimit)
            throw new InvalidDataException("Native message length must be 1 byte through 1 MiB.");
        var header = new byte[4];
        BinaryPrimitives.WriteUInt32LittleEndian(header, (uint)frame.Length);
        await stream.WriteAsync(header, cancellation);
        await stream.WriteAsync(frame, cancellation);
        await stream.FlushAsync(cancellation);
    }

    internal sealed class LineReader(Stream stream)
    {
        private readonly byte[] buffer = new byte[8192];
        private int offset;
        private int count;

        internal async Task<byte[]?> ReadAsync(CancellationToken cancellation = default)
        {
            using var line = new MemoryStream();
            while (true)
            {
                if (offset == count)
                {
                    count = await stream.ReadAsync(buffer, cancellation);
                    offset = 0;
                    if (count == 0)
                    {
                        if (line.Length != 0) throw new EndOfStreamException("Truncated broker JSON line.");
                        return null;
                    }
                }
                var newline = Array.IndexOf(buffer, (byte)10, offset, count - offset);
                var end = newline < 0 ? count : newline;
                if (line.Length + end - offset > PipeLimit)
                    throw new InvalidDataException("Broker line exceeds 16 MiB limit.");
                line.Write(buffer, offset, end - offset);
                offset = newline < 0 ? end : end + 1;
                if (newline >= 0)
                {
                    var bytes = line.ToArray();
                    if (bytes.Length > 0 && bytes[^1] == 13) Array.Resize(ref bytes, bytes.Length - 1);
                    if (bytes.Length == 0) throw new InvalidDataException("Empty broker JSON line.");
                    return bytes;
                }
            }
        }
    }
}
