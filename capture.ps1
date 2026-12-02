# Region screenshot helper for the DSH "Screenshot to composer" plugin.
#
# Runs entirely in memory: the captured bitmap, the cropped selection and the
# PNG bytes never touch the file system. The single JSON line on stdout is the
# only output; its `png` field carries Base64 PNG data (or reports a cancel).
#
#   -WindowTitleSuffix  Window title suffix that identifies the DSH window to
#                       minimize while the user picks a region.
#   -TimeoutMs          Give up (cancel) when no selection happened in time.
#   -NoMinimize         Keep the application window on screen.
#   -Hint               One-line instruction drawn at the top of the picker.
#   -RestoreOnly        Restore a minimized application window and exit; the
#                       host uses this when a helper had to be killed.
#   -AutoSelect         "x,y,w,h" in virtual-screen coordinates: completes the
#                       picker without mouse input (used for verification).
#
# Exit codes: 0 for a result line (including a user cancel), 2 for a failure.

param(
  [string] $WindowTitleSuffix = 'DeepSeek Harness',
  [int] $TimeoutMs = 120000,
  [switch] $NoMinimize,
  [string] $Hint = '',
  [switch] $RestoreOnly,
  [string] $AutoSelect = ''
)

$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms

$source = @'
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

namespace DshScreenshot
{
    internal struct RECT
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    internal static class Native
    {
        [DllImport("user32.dll")]
        internal static extern bool SetProcessDpiAwarenessContext(IntPtr value);

        [DllImport("user32.dll")]
        internal static extern bool SetProcessDPIAware();

        [DllImport("user32.dll")]
        internal static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll")]
        internal static extern int GetWindowTextW(IntPtr hWnd, [MarshalAs(UnmanagedType.LPWStr)] StringBuilder text, int max);

        [DllImport("user32.dll")]
        internal static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);

        [DllImport("user32.dll")]
        internal static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll")]
        internal static extern bool IsIconic(IntPtr hWnd);

        [DllImport("user32.dll")]
        internal static extern bool IsZoomed(IntPtr hWnd);

        [DllImport("user32.dll")]
        internal static extern bool ShowWindow(IntPtr hWnd, int command);

        [DllImport("user32.dll")]
        internal static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        internal static extern bool EnumWindows(EnumWindowsProc callback, IntPtr param);

        internal delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr param);

        internal const int SwMaximize = 3;
        internal const int SwMinimize = 6;
        internal const int SwRestore = 9;

        internal static string TitleOf(IntPtr hWnd)
        {
            StringBuilder text = new StringBuilder(1024);
            GetWindowTextW(hWnd, text, 1024);
            return text.ToString();
        }

        // Visible top-level window whose title ends with the marker; the foreground window wins.
        internal static IntPtr FindAppWindow(string marker)
        {
            if (marker.Length == 0) return IntPtr.Zero;
            IntPtr foreground = GetForegroundWindow();
            if (foreground != IntPtr.Zero && IsWindowVisible(foreground) && TitleOf(foreground).EndsWith(marker, StringComparison.Ordinal))
            {
                return foreground;
            }
            IntPtr found = IntPtr.Zero;
            long best = 0;
            EnumWindows(delegate(IntPtr hWnd, IntPtr param)
            {
                if (!IsWindowVisible(hWnd)) return true;
                if (!TitleOf(hWnd).EndsWith(marker, StringComparison.Ordinal)) return true;
                RECT rect;
                if (!GetWindowRect(hWnd, out rect)) return true;
                long area = (long)(rect.Right - rect.Left) * (long)(rect.Bottom - rect.Top);
                if (area > best)
                {
                    best = area;
                    found = hWnd;
                }
                return true;
            }, IntPtr.Zero);
            return found;
        }

        // Per-monitor DPI awareness keeps screen coordinates in physical pixels.
        internal static void MakeDpiAware()
        {
            try
            {
                // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2; unavailable before Windows 10 1703.
                if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return;
            }
            catch (EntryPointNotFoundException)
            {
            }
            SetProcessDPIAware();
        }
    }

    // Full-screen frozen-desktop region picker: one drag selects, Escape or right click cancels.
    internal sealed class RegionPicker : Form
    {
        private readonly Bitmap shot;
        private readonly Rectangle bounds;
        private readonly Rectangle autoSelection;
        private readonly string hintText;
        private Rectangle selection;
        private Point anchor;
        private bool dragging;
        private float scaleX = 1f;
        private float scaleY = 1f;
        private readonly System.Windows.Forms.Timer timeout;

        internal Rectangle Selected;
        internal bool Cancelled = true;

        internal RegionPicker(Bitmap shot, Rectangle bounds, int timeoutMs, Rectangle autoSelection, string hintText)
        {
            this.shot = shot;
            this.bounds = bounds;
            this.autoSelection = autoSelection;
            this.hintText = string.IsNullOrEmpty(hintText)
                ? "\u62d6\u52a8\u9009\u62e9\u533a\u57df \u00b7 Esc / \u53f3\u952e\u53d6\u6d88"
                : hintText;
            SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.UserPaint, true);
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            ShowInTaskbar = false;
            TopMost = true;
            KeyPreview = true;
            MinimizeBox = false;
            MaximizeBox = false;
            AutoScaleMode = AutoScaleMode.None;
            Bounds = bounds;
            Cursor = Cursors.Cross;
            if (timeoutMs > 0)
            {
                timeout = new System.Windows.Forms.Timer();
                timeout.Interval = timeoutMs;
                timeout.Tick += delegate { timeout.Stop(); Cancelled = true; Close(); };
            }
        }

        protected override void OnShown(EventArgs e)
        {
            base.OnShown(e);
            // A DPI-virtualized window reports client pixels that differ from screen pixels.
            if (ClientSize.Width > 0) scaleX = (float)bounds.Width / ClientSize.Width;
            if (ClientSize.Height > 0) scaleY = (float)bounds.Height / ClientSize.Height;
            Activate();
            BringToFront();
            Focus();
            Native.SetForegroundWindow(Handle);
            if (timeout != null) timeout.Start();
            if (!autoSelection.IsEmpty)
            {
                System.Windows.Forms.Timer auto = new System.Windows.Forms.Timer();
                auto.Interval = 350;
                auto.Tick += delegate
                {
                    auto.Stop();
                    selection = new Rectangle(autoSelection.X - bounds.X, autoSelection.Y - bounds.Y, autoSelection.Width, autoSelection.Height);
                    Complete();
                };
                auto.Start();
            }
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            if (timeout != null) timeout.Stop();
            base.OnFormClosed(e);
        }

        private static Rectangle Normalize(Point a, Point b)
        {
            int x = Math.Min(a.X, b.X);
            int y = Math.Min(a.Y, b.Y);
            return new Rectangle(x, y, Math.Abs(a.X - b.X), Math.Abs(a.Y - b.Y));
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            base.OnMouseDown(e);
            if (e.Button == MouseButtons.Right)
            {
                Cancelled = true;
                Close();
                return;
            }
            if (e.Button != MouseButtons.Left) return;
            anchor = e.Location;
            dragging = true;
            selection = new Rectangle(anchor, Size.Empty);
            Capture = true;
            Invalidate();
        }

        protected override void OnMouseMove(MouseEventArgs e)
        {
            base.OnMouseMove(e);
            if (!dragging) return;
            selection = Normalize(anchor, e.Location);
            Invalidate();
        }

        protected override void OnMouseUp(MouseEventArgs e)
        {
            base.OnMouseUp(e);
            if (!dragging || e.Button != MouseButtons.Left) return;
            dragging = false;
            Capture = false;
            selection = Normalize(anchor, e.Location);
            if (selection.Width < 3 || selection.Height < 3)
            {
                // A click without a drag keeps the picker open.
                selection = Rectangle.Empty;
                Invalidate();
                return;
            }
            Complete();
        }

        protected override void OnKeyDown(KeyEventArgs e)
        {
            base.OnKeyDown(e);
            if (e.KeyCode == Keys.Escape)
            {
                Cancelled = true;
                Close();
            }
        }

        private void Complete()
        {
            int left = bounds.X;
            int top = bounds.Y;
            int right = bounds.X + bounds.Width;
            int bottom = bounds.Y + bounds.Height;
            int x = left + (int)Math.Round(selection.X * scaleX);
            int y = top + (int)Math.Round(selection.Y * scaleY);
            int width = (int)Math.Round(selection.Width * scaleX);
            int height = (int)Math.Round(selection.Height * scaleY);
            if (x < left) x = left;
            if (y < top) y = top;
            if (width < 1) width = 1;
            if (height < 1) height = 1;
            if (x + width > right) width = right - x;
            if (y + height > bottom) height = bottom - y;
            Selected = new Rectangle(x, y, width, height);
            Cancelled = false;
            Close();
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.InterpolationMode = InterpolationMode.NearestNeighbor;
            g.PixelOffsetMode = PixelOffsetMode.Half;
            g.DrawImage(shot, new Rectangle(0, 0, ClientSize.Width, ClientSize.Height));

            Rectangle area = selection;
            if (area.Width <= 0 || area.Height <= 0)
            {
                using (SolidBrush dim = new SolidBrush(Color.FromArgb(96, 0, 0, 0)))
                {
                    g.FillRectangle(dim, ClientRectangle);
                }
            }
            else
            {
                using (SolidBrush dim = new SolidBrush(Color.FromArgb(128, 0, 0, 0)))
                {
                    g.FillRectangle(dim, 0, 0, ClientSize.Width, area.Top);
                    g.FillRectangle(dim, 0, area.Bottom, ClientSize.Width, ClientSize.Height - area.Bottom);
                    g.FillRectangle(dim, 0, area.Top, area.Left, area.Height);
                    g.FillRectangle(dim, area.Right, area.Top, ClientSize.Width - area.Right, area.Height);
                }
                using (Pen border = new Pen(Color.FromArgb(255, 96, 140, 255), 2f))
                {
                    g.DrawRectangle(border, area);
                }
                string size = Math.Round(area.Width * scaleX) + " x " + Math.Round(area.Height * scaleY);
                using (Font font = new Font("Segoe UI", 10f, FontStyle.Regular, GraphicsUnit.Point))
                using (SolidBrush ink = new SolidBrush(Color.White))
                using (SolidBrush plate = new SolidBrush(Color.FromArgb(210, 24, 32, 44)))
                {
                    SizeF measured = g.MeasureString(size, font);
                    float tagLeft = area.Left;
                    float tagTop = area.Bottom + 8f;
                    if (tagTop + measured.Height > ClientSize.Height) tagTop = area.Bottom - measured.Height - 8f;
                    if (tagLeft + measured.Width + 12f > ClientSize.Width) tagLeft = ClientSize.Width - measured.Width - 12f;
                    if (tagLeft < 0) tagLeft = 0;
                    g.FillRectangle(plate, tagLeft, tagTop, measured.Width + 12f, measured.Height + 4f);
                    g.DrawString(size, font, ink, tagLeft + 6f, tagTop + 2f);
                }
            }

            using (Font hintFont = new Font("Segoe UI", 10f, FontStyle.Regular, GraphicsUnit.Point))
            using (SolidBrush hintInk = new SolidBrush(Color.FromArgb(235, 255, 255, 255)))
            using (SolidBrush hintPlate = new SolidBrush(Color.FromArgb(190, 24, 32, 44)))
            {
                SizeF measured = g.MeasureString(hintText, hintFont);
                float hintLeft = (ClientSize.Width - measured.Width) / 2f;
                float hintTop = 24f;
                g.FillRectangle(hintPlate, hintLeft - 10f, hintTop - 4f, measured.Width + 20f, measured.Height + 8f);
                g.DrawString(hintText, hintFont, hintInk, hintLeft, hintTop);
            }
        }

        // Runs the picker on the calling thread, which the host starts as an STA apartment.
        internal static Rectangle? Select(Bitmap shot, Rectangle bounds, int timeoutMs, Rectangle autoSelection, string hintText)
        {
            Application.EnableVisualStyles();
            RegionPicker picker = new RegionPicker(shot, bounds, timeoutMs, autoSelection, hintText);
            Application.Run(picker);
            if (picker.Cancelled) return null;
            Rectangle chosen = picker.Selected;
            if (chosen.Width < 1 || chosen.Height < 1) return null;
            return chosen;
        }
    }

    // GDI screen reading plus DPI and window control, exposed through one entry point.
    public static class Helper
    {
        public static void MakeDpiAware()
        {
            Native.MakeDpiAware();
        }

        public static string AppWindow(string marker)
        {
            IntPtr window = Native.FindAppWindow(marker);
            return window == IntPtr.Zero ? string.Empty : window.ToInt64().ToString();
        }

        public static bool IsMinimized(IntPtr window)
        {
            return Native.IsIconic(window);
        }

        public static bool IsMaximized(IntPtr window)
        {
            return Native.IsZoomed(window);
        }

        public static void Minimize(IntPtr window)
        {
            Native.ShowWindow(window, Native.SwMinimize);
        }

        public static void Restore(IntPtr window, bool maximized)
        {
            // SW_RESTORE would undo a maximized window's zoom, so ask for it explicitly.
            Native.ShowWindow(window, maximized ? Native.SwMaximize : Native.SwRestore);
            Native.SetForegroundWindow(window);
        }

        // Bring an iconic application window back without knowing its earlier zoom state.
        public static bool RestoreMinimized(string marker)
        {
            IntPtr window = Native.FindAppWindow(marker);
            if (window == IntPtr.Zero) return false;
            if (!Native.IsIconic(window)) return false;
            Native.ShowWindow(window, Native.SwRestore);
            Native.SetForegroundWindow(window);
            return true;
        }

        // A throwaway desktop copy warms the capture surface on some drivers.
        public static void Warmup()
        {
            Rectangle bounds = SystemInformation.VirtualScreen;
            using (Bitmap bitmap = new Bitmap(1, 1))
            using (Graphics g = Graphics.FromImage(bitmap))
            {
                g.CopyFromScreen(bounds.X, bounds.Y, 0, 0, new Size(1, 1), CopyPixelOperation.SourceCopy);
            }
        }

        // Copies the whole virtual screen into a new bitmap.
        public static Bitmap CaptureScreen()
        {
            Rectangle bounds = SystemInformation.VirtualScreen;
            Bitmap bitmap = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format32bppArgb);
            using (Graphics g = Graphics.FromImage(bitmap))
            {
                g.CopyFromScreen(bounds.Location, Point.Empty, bounds.Size, CopyPixelOperation.SourceCopy);
            }
            return bitmap;
        }

        public static Rectangle VirtualBounds()
        {
            return SystemInformation.VirtualScreen;
        }

        public static Bitmap Crop(Bitmap source, Rectangle screenRectangle, Rectangle virtualBounds)
        {
            Rectangle local = new Rectangle(screenRectangle.X - virtualBounds.X, screenRectangle.Y - virtualBounds.Y, screenRectangle.Width, screenRectangle.Height);
            local.Intersect(new Rectangle(0, 0, source.Width, source.Height));
            if (local.Width < 1) local.Width = 1;
            if (local.Height < 1) local.Height = 1;
            Bitmap crop = new Bitmap(local.Width, local.Height, PixelFormat.Format32bppArgb);
            using (Graphics g = Graphics.FromImage(crop))
            {
                g.PixelOffsetMode = PixelOffsetMode.Half;
                g.DrawImage(source, new Rectangle(0, 0, local.Width, local.Height), local, GraphicsUnit.Pixel);
            }
            return crop;
        }

        // Runs the picker over a captured desktop; an empty string means the user cancelled.
        public static string Pick(Bitmap shot, int timeoutMs, string autoSelect, string hintText)
        {
            Rectangle bounds = SystemInformation.VirtualScreen;
            Rectangle auto = Rectangle.Empty;
            if (autoSelect.Length > 0)
            {
                string[] parts = autoSelect.Split(',');
                int x, y, w, h;
                if (parts.Length != 4
                    || !int.TryParse(parts[0], out x) || !int.TryParse(parts[1], out y)
                    || !int.TryParse(parts[2], out w) || !int.TryParse(parts[3], out h))
                {
                    throw new ArgumentException("AutoSelect must be x,y,w,h");
                }
                auto = new Rectangle(x, y, w, h);
            }
            Rectangle? chosen = RegionPicker.Select(shot, bounds, timeoutMs, auto, hintText);
            if (!chosen.HasValue) return string.Empty;
            Rectangle value = chosen.Value;
            return value.X + "," + value.Y + "," + value.Width + "," + value.Height;
        }

        public static string EncodePng(Bitmap bitmap)
        {
            using (System.IO.MemoryStream stream = new System.IO.MemoryStream())
            {
                bitmap.Save(stream, ImageFormat.Png);
                return Convert.ToBase64String(stream.ToArray());
            }
        }
    }
}
'@

if ($PSVersionTable.PSVersion.Major -lt 6) {
  Add-Type -TypeDefinition $source -ReferencedAssemblies 'System.dll', 'System.Drawing.dll', 'System.Windows.Forms.dll'
}
else {
  # PowerShell 7 needs explicit metadata references for the desktop assemblies.
  $refs = @([AppContext]::GetData('TRUSTED_PLATFORM_ASSEMBLIES') -split [System.IO.Path]::PathSeparator)
  $refs += [System.Object].Assembly.Location
  $refs += [System.Windows.Forms.Application].Assembly.Location
  $refs += [System.Drawing.Bitmap].Assembly.Location
  $refs = $refs | Where-Object { -not [string]::IsNullOrEmpty($_) } | Select-Object -Unique
  Add-Type -TypeDefinition $source -ReferencedAssemblies $refs
}

function Write-Line([string] $json) {
  [Console]::Out.Write($json + "`n")
  [Console]::Out.Flush()
}

$window = [IntPtr]::Zero
$minimized = $false
$maximized = $false
$screen = $null
$crop = $null
$exitCode = 0

try {
  $apartment = [System.Threading.Thread]::CurrentThread.GetApartmentState().ToString()
  if ($apartment -ne 'STA') {
    throw "the picker needs a single-threaded apartment; start PowerShell with -Sta (current: $apartment)"
  }

  [DshScreenshot.Helper]::MakeDpiAware()

  if ($RestoreOnly) {
    $restored = [DshScreenshot.Helper]::RestoreMinimized($WindowTitleSuffix)
    Write-Line ('{"ok":true,"restored":' + $restored.ToString().ToLowerInvariant() + '}')
    exit 0
  }

  $windowText = [DshScreenshot.Helper]::AppWindow($WindowTitleSuffix)
  if ($windowText.Length -gt 0) { $window = [IntPtr][int64]$windowText }

  if (-not $NoMinimize -and $window -ne [IntPtr]::Zero) {
    $maximized = [DshScreenshot.Helper]::IsMaximized($window)
    [DshScreenshot.Helper]::Minimize($window)
    $minimized = $true
    for ($i = 0; $i -lt 40; $i++) {
      Start-Sleep -Milliseconds 40
      if ([DshScreenshot.Helper]::IsMinimized($window)) { break }
    }
    Start-Sleep -Milliseconds 180
  }

  [DshScreenshot.Helper]::Warmup()
  Start-Sleep -Milliseconds 60
  $screen = [DshScreenshot.Helper]::CaptureScreen()
  $chosen = [DshScreenshot.Helper]::Pick($screen, $TimeoutMs, $AutoSelect, $Hint)

  if ([string]::IsNullOrEmpty($chosen)) {
    Write-Line '{"ok":true,"cancelled":true}'
  }
  else {
    $parts = $chosen.Split(',')
    $rect = New-Object System.Drawing.Rectangle([int]$parts[0], [int]$parts[1], [int]$parts[2], [int]$parts[3])
    $crop = [DshScreenshot.Helper]::Crop($screen, $rect, [DshScreenshot.Helper]::VirtualBounds())
    $base64 = [DshScreenshot.Helper]::EncodePng($crop)
    $payload = '{"ok":true,"cancelled":false,"width":' + $crop.Width + ',"height":' + $crop.Height + ',"png":"' + $base64 + '"}'
    Write-Line $payload
  }
}
catch {
  $message = $_.Exception.Message
  $payload = @{ ok = $false; error = $message } | ConvertTo-Json -Compress
  Write-Line $payload
  $exitCode = 2
}
finally {
  if ($crop -ne $null) { $crop.Dispose() }
  if ($screen -ne $null) { $screen.Dispose() }
  if ($minimized -and $window -ne [IntPtr]::Zero) {
    [DshScreenshot.Helper]::Restore($window, $maximized)
  }
}

exit $exitCode
