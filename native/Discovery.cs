using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;

namespace PairedBrowser.Native;

internal sealed record WindowInfo(string Hwnd, uint Pid, string Process, string? StartTime, string Title,
    string ClassName, string DesktopId, int DesktopHresult, bool Cloaked, bool Iconic, WindowRect Rect);
internal sealed record WindowRect(int Left, int Top, int Right, int Bottom);

internal static class Discovery
{
    internal static WindowInfo GetForegroundEditor()
    {
        var foreground = GetForegroundWindow();
        var hwnd = unchecked((ulong)foreground.ToInt64()).ToString(CultureInfo.InvariantCulture);
        var window = GetWindows().SingleOrDefault(w => w.Hwnd == hwnd && w.Process.Equals("Code", StringComparison.OrdinalIgnoreCase));
        if (window is null || GetForegroundWindow() != foreground)
            throw new InvalidOperationException("Foreground window is not a stable eligible VS Code window. Invoke registration from that editor window.");
        return window;
    }
    // Agents run inside a VS Code window or the Claude desktop app.
    internal static bool IsHostProcess(string processName) =>
        processName.Equals("Code", StringComparison.OrdinalIgnoreCase) || processName.Equals("claude", StringComparison.OrdinalIgnoreCase);

    internal static bool IsWindowOnCurrentVirtualDesktop(string hwnd)
    {
        var initialized = CoInitializeEx(IntPtr.Zero, 2);
        if (initialized < 0 && initialized != unchecked((int)0x80010106))
            Marshal.ThrowExceptionForHR(initialized);
        IVirtualDesktopManager? manager = null;
        try
        {
            var clsid = new Guid("aa509086-5ca9-4c25-8f95-589d3c07b48a");
            var iid = typeof(IVirtualDesktopManager).GUID;
            Marshal.ThrowExceptionForHR(CoCreateInstance(ref clsid, IntPtr.Zero, 1, ref iid, out manager));
            var hr = manager.IsWindowOnCurrentVirtualDesktop(ParseHwnd(hwnd), out var onCurrent);
            if (hr < 0) Marshal.ThrowExceptionForHR(hr);
            return onCurrent;
        }
        finally
        {
            if (manager is not null) Marshal.FinalReleaseComObject(manager);
            if (initialized >= 0) CoUninitialize();
        }
    }

    internal static IntPtr ParseHwnd(string hwnd)
    {
        if (!ulong.TryParse(hwnd, NumberStyles.None, CultureInfo.InvariantCulture, out var value) || value == 0)
            throw new ArgumentException("HWND must be a nonzero decimal string.");
        return new IntPtr(unchecked((long)value));
    }

    internal static List<WindowInfo> GetWindows()
    {
        var initialized = CoInitializeEx(IntPtr.Zero, 2);
        if (initialized < 0 && initialized != unchecked((int)0x80010106))
            Marshal.ThrowExceptionForHR(initialized);
        IVirtualDesktopManager? manager = null;
        var previousDpi = SetThreadDpiAwarenessContext(new IntPtr(-4));
        if (previousDpi == IntPtr.Zero)
        {
            if (initialized >= 0) CoUninitialize();
            throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(), "Could not enable DPI-aware window coordinates.");
        }
        try
        {
            var clsid = new Guid("aa509086-5ca9-4c25-8f95-589d3c07b48a");
            var iid = typeof(IVirtualDesktopManager).GUID;
            Marshal.ThrowExceptionForHR(CoCreateInstance(ref clsid, IntPtr.Zero, 1, ref iid, out manager));
            var windows = new List<WindowInfo>();
            EnumWindowProc callback = (hwnd, _) =>
            {
                // Windows may close during enumeration. Treat each identity as a snapshot.
                var className = new StringBuilder(256);
                if (GetClassName(hwnd, className, className.Capacity) == 0 || className.ToString() != "Chrome_WidgetWin_1")
                    return true;
                GetWindowThreadProcessId(hwnd, out var pid);
                string processName;
                string? startTime = null;
                try
                {
                    using var process = Process.GetProcessById(checked((int)pid));
                    processName = process.ProcessName;
                    if (!IsHostProcess(processName) && !processName.Equals("msedge", StringComparison.OrdinalIgnoreCase))
                        return true;
                    try { startTime = process.StartTime.ToUniversalTime().ToString("O", CultureInfo.InvariantCulture); }
                    catch (Exception e) when (e is System.ComponentModel.Win32Exception or InvalidOperationException or NotSupportedException) { }
                }
                catch (Exception e) when (e is ArgumentException or System.ComponentModel.Win32Exception or InvalidOperationException)
                {
                    return true;
                }
                var title = new StringBuilder(Math.Clamp(GetWindowTextLength(hwnd) + 1, 2, 65536));
                if (GetWindowText(hwnd, title, title.Capacity) == 0 || string.IsNullOrWhiteSpace(title.ToString()))
                    return true;
                var hr = manager.GetWindowDesktopId(hwnd, out var desktop);
                if (hr < 0 || desktop == Guid.Empty || !GetWindowRect(hwnd, out var rect))
                    return true;
                var cloakHr = DwmGetWindowAttribute(hwnd, 14, out var cloaked, sizeof(int));
                if (cloakHr < 0)
                    Console.Error.WriteLine($"PairedBrowser.Native: Could not read cloak state for HWND {hwnd}: HRESULT 0x{cloakHr:X8}.");
                windows.Add(new WindowInfo(unchecked((ulong)hwnd.ToInt64()).ToString(CultureInfo.InvariantCulture), pid,
                    processName, startTime, title.ToString(), className.ToString(), desktop.ToString("D"), hr,
                    cloaked != 0, IsIconic(hwnd), new WindowRect(rect.Left, rect.Top, rect.Right, rect.Bottom)));
                return true;
            };
            if (!EnumWindows(callback, IntPtr.Zero))
                throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(), "EnumWindows failed.");
            return windows;
        }
        finally
        {
            if (manager is not null) Marshal.FinalReleaseComObject(manager);
            SetThreadDpiAwarenessContext(previousDpi);
            if (initialized >= 0) CoUninitialize();
        }
    }

    // Method order is the documented IUnknown vtable: slots 3, 4, and 5.
    [ComImport, Guid("a5cd92ff-29be-454c-8d04-d82879fb3f1b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IVirtualDesktopManager
    {
        [PreserveSig] int IsWindowOnCurrentVirtualDesktop(IntPtr hwnd, [MarshalAs(UnmanagedType.Bool)] out bool onCurrentDesktop);
        [PreserveSig] int GetWindowDesktopId(IntPtr hwnd, out Guid desktopId);
        [PreserveSig] int MoveWindowToDesktop(IntPtr hwnd, [In] ref Guid desktopId);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Rect { public int Left; public int Top; public int Right; public int Bottom; }
    private delegate bool EnumWindowProc(IntPtr hwnd, IntPtr lParam);
    [DllImport("ole32.dll")] private static extern int CoInitializeEx(IntPtr reserved, uint coInit);
    [DllImport("ole32.dll")] private static extern void CoUninitialize();
    [DllImport("ole32.dll", ExactSpelling = true)]
    private static extern int CoCreateInstance(ref Guid clsid, IntPtr outer, uint context, ref Guid iid,
        [MarshalAs(UnmanagedType.Interface)] out IVirtualDesktopManager manager);
    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)] private static extern bool EnumWindows(EnumWindowProc callback, IntPtr lParam);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "GetClassNameW")]
    private static extern int GetClassName(IntPtr hwnd, StringBuilder text, int count);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "GetWindowTextW")]
    private static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int count);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "GetWindowTextLengthW")]
    private static extern int GetWindowTextLength(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)] private static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)] private static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll", SetLastError = true)] private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hwnd, uint attribute, out int value, int size);
}
