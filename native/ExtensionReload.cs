using System.Diagnostics;
using System.Text.RegularExpressions;
using System.Windows.Automation;

namespace PairedBrowser.Native;

// A narrow native action for an explicitly leased Extensions manager tab.
// No focus, address-bar writes, global input, browser flags, or window changes.
internal static class ExtensionReload
{
    internal static object Run(string[] args)
    {
        var values = args.Select(a => a.Split('=', 2)).ToDictionary(a => a[0], a => a.Length == 2 ? a[1] : "");
        var allowed = new[] { "--hwnd", "--pid", "--start-time", "--desktop", "--extension-id", "--expected-version", "--inspect", "--select-manager" };
        if (values.Keys.Any(k => !allowed.Contains(k))) throw new ArgumentException("Unknown extension-reload option.");
        var hwnd = values["--hwnd"];
        var expectedPid = uint.Parse(values["--pid"]);
        var expectedStart = values["--start-time"];
        var desktop = values["--desktop"];
        var id = values["--extension-id"];
        if (!Regex.IsMatch(id, "^[a-p]{32}$")) throw new ArgumentException("An exact extension ID is required.");
        using var mutex = new Mutex(false, @"Local\PairedBrowser.ExtensionReload." + hwnd);
        if (!mutex.WaitOne(0)) throw new InvalidOperationException("An extension reload is already in progress for this window.");
        try
        {
            AutomationElement Window()
            {
                var w = Discovery.GetWindows().Single(w => w.Hwnd == hwnd);
                if (w.Process != "msedge" || w.Pid != expectedPid || w.StartTime != expectedStart || w.DesktopId != desktop)
                    throw new InvalidOperationException("Paired Edge window identity changed.");
                return AutomationElement.FromHandle(Discovery.ParseHwnd(hwnd));
            }
            if (values.ContainsKey("--select-manager"))
            {
                var tabs = Window().FindAll(TreeScope.Descendants,
                    new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TabItem));
                var managers = tabs.Cast<AutomationElement>().Where(t => t.Current.Name.StartsWith("Extensions - Memory usage", StringComparison.Ordinal) || t.Current.Name == "Extensions").ToArray();
                if (managers.Length != 1 || !managers[0].TryGetCurrentPattern(SelectionItemPattern.Pattern, out var selection))
                    throw new InvalidOperationException("No unique accessible Extensions manager tab can be selected.");
                ((SelectionItemPattern)selection).Select();
            }
            AutomationElement Manager()
            {
                var root = Window();
                var address = root.FindFirst(TreeScope.Descendants,
                    new PropertyCondition(AutomationElement.AutomationIdProperty, "view_1017"));
                if (address is null || !address.TryGetCurrentPattern(ValuePattern.Pattern, out var p))
                    throw new InvalidOperationException("Edge address value is unavailable; no reload was invoked.");
                var uri = new Uri(((ValuePattern)p).Current.Value);
                if (uri.Scheme != "edge" || uri.Host != "extensions" || uri.AbsolutePath != "/")
                    throw new InvalidOperationException("The active paired tab must be edge://extensions/.");
                return root.FindFirst(TreeScope.Descendants, new AndCondition(
                    new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Document),
                    new PropertyCondition(AutomationElement.NameProperty, "Extensions")))
                    ?? throw new InvalidOperationException("Extensions manager document is unavailable.");
            }
            AutomationElement Card()
            {
                var cards = Manager().FindAll(TreeScope.Descendants,
                    new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.ListItem));
                var matches = cards.Cast<AutomationElement>().Where(c => c.FindFirst(TreeScope.Descendants,
                    new AndCondition(new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Text),
                        new PropertyCondition(AutomationElement.NameProperty, id))) is not null).ToArray();
                if (matches.Length != 1) throw new InvalidOperationException("No unique installed extension card matches the requested ID.");
                return matches[0];
            }
            object Read(AutomationElement card)
            {
                var group = card.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Group));
                var label = group.Current.Name;
                var match = Regex.Match(label, @"^(.*?) Version ([0-9.]+) Unpacked extension Extension (on|off)$");
                if (!match.Success) throw new InvalidOperationException("Only unpacked extension cards are supported.");
                return new { name = match.Groups[1].Value, version = match.Groups[2].Value, enabled = match.Groups[3].Value == "on" };
            }
            var card = Card();
            var before = Read(card);
            if (values.ContainsKey("--inspect")) return new { version = 1, hwnd, extensionId = id, observed = before };
            var reload = card.FindFirst(TreeScope.Descendants, new AndCondition(
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button),
                new PropertyCondition(AutomationElement.NameProperty, "Reload")));
            if (reload is null || !reload.Current.IsEnabled || !reload.TryGetCurrentPattern(InvokePattern.Pattern, out var action))
                throw new InvalidOperationException("This unpacked extension has no enabled Reload control.");
            Manager(); // Recheck the route immediately before the single mutation.
            ((InvokePattern)action).Invoke();
            var timer = Stopwatch.StartNew();
            object? after = null;
            while (timer.ElapsedMilliseconds < 8000)
            {
                card = Card();
                var group = card.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Group));
                if (!values.TryGetValue("--expected-version", out var expected) || group.Current.Name.Contains(" Version " + expected + " Unpacked extension ", StringComparison.Ordinal))
                {
                    after = Read(card);
                    break;
                }
                Thread.Sleep(100);
            }
            if (after is null) throw new InvalidOperationException("Reload was invoked, but the expected version was not observed. Do not blindly repeat it.");
            return new { version = 1, hwnd, extensionId = id, invoked = true, before, after, windowFocused = false };
        }
        finally { mutex.ReleaseMutex(); }
    }
}
