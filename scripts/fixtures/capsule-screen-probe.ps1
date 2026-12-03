$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

public static class CapsuleDesktop {
    const uint PreviousWindow = 3, RootAncestor = 2;
    const int CloakedAttribute = 14, DrawingSizeDip = 64;
    const uint CopyLayeredPixels = 0x40CC0020;
    [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] public struct Point { public int X, Y; }
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern int GetWindowRgnBox(IntPtr hwnd, out Rect rect);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr hwnd, uint command);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPhysicalPoint(Point p);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
    [DllImport("user32.dll")] static extern bool GetCursorPos(out Point p);
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr hwnd);
    [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr hwnd, IntPtr dc);
    [DllImport("gdi32.dll")] static extern bool BitBlt(IntPtr dst, int x, int y, int w, int h, IntPtr src, int sx, int sy, uint op);
    [DllImport("dwmapi.dll")] static extern int DwmFlush();
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out int value, int size);

    public static void Init() { SetThreadDpiAwarenessContext(new IntPtr(-4)); }
    static IntPtr RootAt(int x, int y) {
        return GetAncestor(WindowFromPhysicalPoint(new Point { X = x, Y = y }), RootAncestor);
    }
    static bool Visible(IntPtr hwnd) {
        int cloaked;
        return IsWindowVisible(hwnd) && (DwmGetWindowAttribute(hwnd, CloakedAttribute, out cloaked, sizeof(int)) != 0 || cloaked == 0);
    }
    static Rectangle Bounds(IntPtr hwnd) {
        Rect r;
        if (!GetWindowRect(hwnd, out r)) throw new InvalidOperationException("Missing fixture window");
        return Rectangle.FromLTRB(r.Left,r.Top,r.Right,r.Bottom);
    }

    public static bool Owned(IntPtr win, IntPtr back) {
        var r = Bounds(win);
        var inset = Bounds(back);
        inset.Inflate(-8,-8);
        Point cursor;
        var centerHit = RootAt(r.Left + r.Width/2, r.Top + r.Height/2);
        if (!Visible(win) || !Visible(back) || r.Width < 8 || r.Height < 8 ||
            r.Width > 512 || r.Height > 512 || !inset.Contains(r) ||
            !GetCursorPos(out cursor) || r.Contains(cursor.X,cursor.Y) ||
            (centerHit != win && centerHit != back)) return false;
        for (var other = GetWindow(back, PreviousWindow); other != IntPtr.Zero; other = GetWindow(other, PreviousWindow)) {
            if (other != win && Visible(other) && Bounds(other).IntersectsWith(r)) return false;
        }
        foreach (var x in new[]{r.Left+1,r.Right-2}) foreach (var y in new[]{r.Top+1,r.Bottom-2}) {
            var hit = RootAt(x,y);
            if (hit != win && hit != back) return false;
        }
        return true;
    }

    static Bitmap CopyRect(Rectangle r) {
        var bitmap = new Bitmap(r.Width,r.Height,PixelFormat.Format32bppRgb);
        try {
            using (var graphics = Graphics.FromImage(bitmap)) {
                var dst = graphics.GetHdc();
                var src = GetDC(IntPtr.Zero);
                try {
                    if (src == IntPtr.Zero || !BitBlt(dst, 0, 0, r.Width, r.Height, src, r.Left, r.Top, CopyLayeredPixels))
                        throw new InvalidOperationException("Desktop BitBlt failed");
                } finally {
                    if (src != IntPtr.Zero) ReleaseDC(IntPtr.Zero,src);
                    graphics.ReleaseHdc(dst);
                }
            }
            return bitmap;
        } catch { bitmap.Dispose(); throw; }
    }
    public class Frame {
        public int time, markerPixels, green, greenWidth, greenHeight, greenLeft, greenTop;
        public int[] bounds;
        public double x, y;
        public bool passThrough, hitsAt23;
        public string file;
    }
    public static Frame Sample(IntPtr win, IntPtr back, string directory, int index, bool entry) {
        if (!Owned(win,back)) throw new InvalidOperationException("Fixture is occluded or cursor is inside; desktop read cancelled");
        var r = Bounds(win);
        var leftMargin = Math.Max(1, (int)Math.Round(r.Width * 2.0 / DrawingSizeDip));
        if (RootAt(r.Left+leftMargin,r.Top+r.Height/2) != back) throw new InvalidOperationException("Transparent margin captures input");
        using (var bitmap = CopyRect(r)) {
            var check = bitmap.GetPixel(leftMargin,r.Height/2);
            if (Math.Abs(check.R-19)>2 || Math.Abs(check.G-41)>2 || Math.Abs(check.B-63)>2)
                throw new InvalidOperationException("Backing color did not match; discarding capture");
            var frame = new Frame {
                bounds=new[]{r.Left,r.Top,r.Width,r.Height}, passThrough=true
            };
            int minX = r.Width, maxX = -1, minY = r.Height, maxY = -1;
            long markerWeight = 0;
            var data = bitmap.LockBits(new Rectangle(0,0,r.Width,r.Height),ImageLockMode.ReadOnly,PixelFormat.Format32bppRgb);
            try {
                var bytes = new byte[data.Stride*r.Height];
                Marshal.Copy(data.Scan0,bytes,0,bytes.Length);
                for (int y = 0; y < r.Height; y++) {
                    for (int x = 0; x < r.Width; x++) {
                        int i = y * data.Stride + x * 4;
                        int blue = bytes[i], green = bytes[i+1], red = bytes[i+2];
                        int magenta = Math.Min(red, blue) - green;
                        if (magenta > 50) {
                            frame.markerPixels++;
                            markerWeight += magenta;
                            frame.x += x * magenta;
                            frame.y += y * magenta;
                        }
                        if (green > 110 && green > red + 45 && green > blue + 30) {
                            frame.green++;
                            minX = Math.Min(x,minX);
                            maxX = Math.Max(x,maxX);
                            minY = Math.Min(y,minY);
                            maxY = Math.Max(y,maxY);
                        }
                    }
                }
            } finally { bitmap.UnlockBits(data); }
            if (!Owned(win,back) || (!entry && frame.markerPixels == 0)) throw new InvalidOperationException("Fixture marker missing or obscured; discarding capture");
            if (frame.markerPixels > 0) {
                frame.x = r.Left + frame.x / markerWeight;
                frame.y = r.Top + frame.y / markerWeight;
                if (RootAt((int)Math.Round(frame.x),(int)Math.Round(frame.y)) != win)
                    throw new InvalidOperationException("Visible center does not receive mouse input");
                frame.hitsAt23 = RootAt((int)Math.Round(frame.x - 23.0 * r.Width / DrawingSizeDip), (int)Math.Round(frame.y)) == win;
            }
            if (frame.green > 0) {
                frame.greenLeft = minX;
                frame.greenTop = minY;
                frame.greenWidth = maxX - minX + 1;
                frame.greenHeight = maxY - minY + 1;
            }
            if (!String.IsNullOrEmpty(directory)) {
                frame.file=index.ToString("D3")+".png";
                bitmap.Save(Path.Combine(directory,frame.file),ImageFormat.Png);
            }
            return frame;
        }
    }
    public static List<Frame> Record(IntPtr win, IntPtr back, string directory, bool entry) {
        var frames = new List<Frame>();
        DwmFlush();
        var watch = Stopwatch.StartNew();
        while (watch.ElapsedMilliseconds < 500) {
            long next = watch.ElapsedMilliseconds + 8;
            var frame = Sample(win,back,directory,frames.Count,entry);
            frame.time=(int)watch.ElapsedMilliseconds;
            frames.Add(frame);
            while (watch.ElapsedMilliseconds < next) Thread.Yield();
        }
        return frames;
    }
    public static object Restored(IntPtr win, IntPtr back) {
        var r = Bounds(win);
        var x = r.Left + (int)(r.Width * (r.Width >= r.Height ? 0.8 : 0.5));
        var y = r.Top + (int)(r.Height * (r.Height > r.Width ? 0.8 : 0.5));
        Rect region;
        var regionType = GetWindowRgnBox(win, out region);
        var owned = Owned(win,back);
        return new { restored=owned && RootAt(x,y)==win, owned, bounds=new[]{r.X,r.Y,r.Width,r.Height},
            input=RootAt(x,y)==win, regionType, region=new[]{region.Left,region.Top,region.Right,region.Bottom} };
    }
}
'@ -ReferencedAssemblies @('System.Drawing','System.dll')
[CapsuleDesktop]::Init()

while ($line = [Console]::ReadLine()) {
    try {
        $request = $line | ConvertFrom-Json
        $target = [IntPtr][long]$request.target
        $back = [IntPtr][long]$request.backdrop
        switch ($request.action) {
            'ready' { $result = @{ owned = [CapsuleDesktop]::Owned($target,$back) } }
            'baseline' { $result = [CapsuleDesktop]::Sample($target,$back,'',0,$false) }
            { $_ -in @('entry','record') } {
                [Console]::WriteLine('{"armed":true}')
                $result = [CapsuleDesktop]::Record($target,$back,[string]$request.directory,($request.action -eq 'entry'))
            }
            'restored' { $result = [CapsuleDesktop]::Restored($target,$back) }
            default { throw "Unexpected capture command" }
        }
        [Console]::WriteLine((ConvertTo-Json -InputObject $result -Compress -Depth 4))
    } catch {
        [Console]::WriteLine((@{ error=$_.Exception.GetBaseException().Message } | ConvertTo-Json -Compress))
    }
}
