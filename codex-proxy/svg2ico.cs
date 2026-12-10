// ==========================================================================
//  SVG 批次轉多尺寸 Windows .ico 圖示（16~256 px PNG-ICO）
//  編譯：csc /nologo /utf8output /codepage:65001 /target:exe /optimize+ /r:System.dll /r:System.Drawing.dll /r:System.Xml.dll svg2ico.cs
//  用法：
//    1) 不帶參數執行：自動遞迴掃描同目錄與子資料夾內所有 .svg 並轉出同名 .ico
//    2) 帶入 .svg 或資料夾路徑（支援拖曳）
//    3) 指定單檔輸出：svg2ico.exe input.svg output.ico
//  Windows 內建 csc.exe 為 C# 5 編譯器，不使用 $"..."、?.、nameof 等語法。
// ==========================================================================
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Text.RegularExpressions;
using System.Xml;

internal static class Program
{
    private static readonly int[] IconSizes = new int[] { 16, 24, 32, 48, 64, 128, 256 };

    private static int Main(string[] args)
    {
        List<string> inputs = new List<string>();
        string explicitOut = null;

        if (args == null || args.Length == 0)
        {
            string baseDir = AppDomain.CurrentDomain.BaseDirectory;
            CollectSvgs(baseDir, inputs);
        }
        else if (args.Length == 2 &&
                 File.Exists(args[0]) &&
                 args[1].EndsWith(".ico", StringComparison.OrdinalIgnoreCase))
        {
            inputs.Add(Path.GetFullPath(args[0]));
            explicitOut = Path.GetFullPath(args[1]);
        }
        else
        {
            foreach (string raw in args)
            {
                if (string.IsNullOrEmpty(raw)) continue;
                string p = Path.GetFullPath(raw);
                if (Directory.Exists(p))
                    CollectSvgs(p, inputs);
                else if (File.Exists(p) && p.EndsWith(".svg", StringComparison.OrdinalIgnoreCase))
                    inputs.Add(p);
                else
                    Console.WriteLine("[略過] 找不到或非 .svg：" + raw);
            }
        }

        if (inputs.Count == 0)
        {
            Console.WriteLine("找不到任何 .svg 檔案。");
            return 1;
        }

        int ok = 0;
        int fail = 0;
        for (int i = 0; i < inputs.Count; i++)
        {
            string svgPath = inputs[i];
            string icoPath = explicitOut ?? Path.ChangeExtension(svgPath, ".ico");
            try
            {
                SvgRenderer renderer = SvgRenderer.Load(svgPath);
                WriteIco(renderer, icoPath);
                Console.WriteLine("[OK] " + svgPath + " -> " + icoPath);
                ok++;
            }
            catch (Exception ex)
            {
                Console.WriteLine("[FAILED] " + svgPath + " : " + ex.Message);
                fail++;
            }
        }

        Console.WriteLine("完成：成功 " + ok + " 個，失敗 " + fail + " 個。");
        return fail > 0 ? 1 : 0;
    }

    private static void CollectSvgs(string dir, List<string> list)
    {
        string name = Path.GetFileName(dir.TrimEnd('\\', '/'));
        if (string.Equals(name, ".git", StringComparison.OrdinalIgnoreCase) ||
            string.Equals(name, "node_modules", StringComparison.OrdinalIgnoreCase))
            return;

        foreach (string f in Directory.GetFiles(dir, "*.svg"))
            list.Add(Path.GetFullPath(f));

        foreach (string sub in Directory.GetDirectories(dir))
            CollectSvgs(sub, list);
    }

    private static void WriteIco(SvgRenderer renderer, string icoPath)
    {
        List<byte[]> pngs = new List<byte[]>();
        foreach (int s in IconSizes)
        {
            using (Bitmap bmp = renderer.Render(s))
            using (MemoryStream ms = new MemoryStream())
            {
                bmp.Save(ms, ImageFormat.Png);
                pngs.Add(ms.ToArray());
            }
        }

        string dir = Path.GetDirectoryName(icoPath);
        if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir))
            Directory.CreateDirectory(dir);

        using (FileStream fs = File.Create(icoPath))
        using (BinaryWriter bw = new BinaryWriter(fs))
        {
            bw.Write((ushort)0);
            bw.Write((ushort)1);
            bw.Write((ushort)IconSizes.Length);
            int offset = 6 + 16 * IconSizes.Length;
            for (int i = 0; i < IconSizes.Length; i++)
            {
                byte dim = (byte)(IconSizes[i] >= 256 ? 0 : IconSizes[i]);
                bw.Write(dim);
                bw.Write(dim);
                bw.Write((byte)0);
                bw.Write((byte)0);
                bw.Write((ushort)1);
                bw.Write((ushort)32);
                bw.Write((uint)pngs[i].Length);
                bw.Write((uint)offset);
                offset += pngs[i].Length;
            }
            foreach (byte[] p in pngs)
                bw.Write(p);
        }
    }
}

internal sealed class SvgGradientStop
{
    public float Offset;
    public Color Color;
}

internal sealed class SvgLinearGradient
{
    public float X1 = 0f;
    public float Y1 = 0f;
    public float X2 = 1f;
    public float Y2 = 0f;
    public bool UserSpaceOnUse = false;
    public bool HasRotate = false;
    public float RotateDeg = 0f;
    public float RotateCx = 0.5f;
    public float RotateCy = 0.5f;
    public List<SvgGradientStop> Stops = new List<SvgGradientStop>();
}

internal sealed class SvgStyle
{
    public string Fill = "black";
    public string Stroke = "none";
    public float StrokeWidth = 1f;
    public LineCap LineCap = LineCap.Flat;
    public LineJoin LineJoin = LineJoin.Miter;
    public float Opacity = 1f;
    public float FillOpacity = 1f;
    public float StrokeOpacity = 1f;

    public SvgStyle Clone()
    {
        return (SvgStyle)MemberwiseClone();
    }
}

internal sealed class SvgRenderer
{
    private readonly XmlElement _root;
    private readonly float _vbX, _vbY, _vbW, _vbH;
    private readonly Dictionary<string, SvgLinearGradient> _gradients = new Dictionary<string, SvgLinearGradient>();

    private SvgRenderer(XmlElement root, float vbX, float vbY, float vbW, float vbH)
    {
        _root = root;
        _vbX = vbX;
        _vbY = vbY;
        _vbW = vbW;
        _vbH = vbH;
        ParseDefs(root);
    }

    public static SvgRenderer Load(string path)
    {
        XmlDocument doc = new XmlDocument();
        doc.XmlResolver = null;
        doc.Load(path);
        XmlElement root = doc.DocumentElement;
        if (root == null || root.LocalName != "svg")
            throw new InvalidDataException("不是有效的 SVG 檔案。");

        float vbX = 0f, vbY = 0f, vbW = 100f, vbH = 100f;
        string vb = root.GetAttribute("viewBox");
        if (!string.IsNullOrEmpty(vb))
        {
            float[] nums = ParseNumbers(vb);
            if (nums.Length >= 4)
            {
                vbX = nums[0]; vbY = nums[1]; vbW = nums[2]; vbH = nums[3];
            }
        }
        else
        {
            float w = ParseFloatAttr(root, "width", 100f);
            float h = ParseFloatAttr(root, "height", 100f);
            vbW = w; vbH = h;
        }

        return new SvgRenderer(root, vbX, vbY, vbW, vbH);
    }

    public Bitmap Render(int size)
    {
        Bitmap bmp = new Bitmap(size, size, PixelFormat.Format32bppArgb);
        using (Graphics g = Graphics.FromImage(bmp))
        {
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.CompositingQuality = CompositingQuality.HighQuality;
            g.Clear(Color.Transparent);

            float scale = Math.Min(size / _vbW, size / _vbH);
            float dx = (size - _vbW * scale) * 0.5f - _vbX * scale;
            float dy = (size - _vbH * scale) * 0.5f - _vbY * scale;

            g.TranslateTransform(dx, dy);
            g.ScaleTransform(scale, scale);

            SvgStyle baseStyle = ApplyStyle(_root, new SvgStyle());
            RenderChildren(g, _root, baseStyle);
        }
        return bmp;
    }

    private void ParseDefs(XmlElement parent)
    {
        foreach (XmlNode n in parent.ChildNodes)
        {
            XmlElement el = n as XmlElement;
            if (el == null) continue;
            if (el.LocalName == "linearGradient")
            {
                string id = el.GetAttribute("id");
                if (!string.IsNullOrEmpty(id))
                    _gradients[id] = ParseLinearGradient(el);
            }
            else
            {
                ParseDefs(el);
            }
        }
    }

    private SvgLinearGradient ParseLinearGradient(XmlElement el)
    {
        SvgLinearGradient lg = new SvgLinearGradient();
        lg.UserSpaceOnUse = string.Equals(el.GetAttribute("gradientUnits"), "userSpaceOnUse", StringComparison.OrdinalIgnoreCase);
        lg.X1 = ParsePercentOrFloat(el.GetAttribute("x1"), 0f);
        lg.Y1 = ParsePercentOrFloat(el.GetAttribute("y1"), 0f);
        lg.X2 = ParsePercentOrFloat(el.GetAttribute("x2"), 1f);
        lg.Y2 = ParsePercentOrFloat(el.GetAttribute("y2"), 0f);

        string gt = el.GetAttribute("gradientTransform");
        if (!string.IsNullOrEmpty(gt))
        {
            Match m = Regex.Match(gt, @"rotate\(\s*([^)]+)\)");
            if (m.Success)
            {
                float[] nums = ParseNumbers(m.Groups[1].Value);
                if (nums.Length >= 1)
                {
                    lg.HasRotate = true;
                    lg.RotateDeg = nums[0];
                    if (nums.Length >= 3) { lg.RotateCx = nums[1]; lg.RotateCy = nums[2]; }
                }
            }
        }

        foreach (XmlNode n in el.ChildNodes)
        {
            XmlElement stopEl = n as XmlElement;
            if (stopEl == null || stopEl.LocalName != "stop") continue;
            SvgGradientStop st = new SvgGradientStop();
            st.Offset = Clamp01(ParsePercentOrFloat(stopEl.GetAttribute("offset"), 0f));
            Color c = ParseColor(stopEl.GetAttribute("stop-color"), Color.Black);
            float sop = ParseFloatStr(stopEl.GetAttribute("stop-opacity"), 1f);
            st.Color = Color.FromArgb(ClampByte((int)Math.Round(c.A * Clamp01(sop))), c.R, c.G, c.B);
            lg.Stops.Add(st);
        }

        lg.Stops.Sort(delegate(SvgGradientStop a, SvgGradientStop b) { return a.Offset.CompareTo(b.Offset); });
        return lg;
    }

    private void RenderChildren(Graphics g, XmlElement parent, SvgStyle parentStyle)
    {
        foreach (XmlNode n in parent.ChildNodes)
        {
            XmlElement el = n as XmlElement;
            if (el == null) continue;
            string tag = el.LocalName;
            if (tag == "defs" || tag == "linearGradient" || tag == "title" || tag == "desc") continue;

            SvgStyle style = ApplyStyle(el, parentStyle);
            if (tag == "g")
            {
                RenderChildren(g, el, style);
                continue;
            }

            using (GraphicsPath path = BuildPath(el, tag))
            {
                if (path == null) continue;
                FillAndStroke(g, path, style);
            }
        }
    }

    private GraphicsPath BuildPath(XmlElement el, string tag)
    {
        GraphicsPath path = new GraphicsPath();
        if (tag == "rect")
        {
            float x = ParseFloatAttr(el, "x", 0f);
            float y = ParseFloatAttr(el, "y", 0f);
            float w = ParseFloatAttr(el, "width", 0f);
            float h = ParseFloatAttr(el, "height", 0f);
            float rx = ParseFloatAttr(el, "rx", -1f);
            float ry = ParseFloatAttr(el, "ry", -1f);
            if (rx < 0 && ry >= 0) rx = ry;
            if (ry < 0 && rx >= 0) ry = rx;
            if (rx <= 0 || ry <= 0)
            {
                path.AddRectangle(new RectangleF(x, y, w, h));
            }
            else
            {
                rx = Math.Min(rx, w * 0.5f);
                ry = Math.Min(ry, h * 0.5f);
                float dx = rx * 2f;
                float dy = ry * 2f;
                path.AddArc(x, y, dx, dy, 180, 90);
                path.AddArc(x + w - dx, y, dx, dy, 270, 90);
                path.AddArc(x + w - dx, y + h - dy, dx, dy, 0, 90);
                path.AddArc(x, y + h - dy, dx, dy, 90, 90);
                path.CloseFigure();
            }
            return path;
        }
        if (tag == "circle")
        {
            float cx = ParseFloatAttr(el, "cx", 0f);
            float cy = ParseFloatAttr(el, "cy", 0f);
            float r = ParseFloatAttr(el, "r", 0f);
            path.AddEllipse(cx - r, cy - r, r * 2f, r * 2f);
            return path;
        }
        if (tag == "ellipse")
        {
            float cx = ParseFloatAttr(el, "cx", 0f);
            float cy = ParseFloatAttr(el, "cy", 0f);
            float rx = ParseFloatAttr(el, "rx", 0f);
            float ry = ParseFloatAttr(el, "ry", 0f);
            path.AddEllipse(cx - rx, cy - ry, rx * 2f, ry * 2f);
            return path;
        }
        if (tag == "line")
        {
            float x1 = ParseFloatAttr(el, "x1", 0f);
            float y1 = ParseFloatAttr(el, "y1", 0f);
            float x2 = ParseFloatAttr(el, "x2", 0f);
            float y2 = ParseFloatAttr(el, "y2", 0f);
            path.AddLine(x1, y1, x2, y2);
            return path;
        }
        if (tag == "polyline" || tag == "polygon")
        {
            float[] pts = ParseNumbers(el.GetAttribute("points"));
            if (pts.Length >= 4)
            {
                PointF[] arr = new PointF[pts.Length / 2];
                for (int i = 0; i < arr.Length; i++)
                    arr[i] = new PointF(pts[i * 2], pts[i * 2 + 1]);
                if (tag == "polygon") path.AddPolygon(arr);
                else path.AddLines(arr);
            }
            return path;
        }
        if (tag == "path")
        {
            ParseSvgPathData(el.GetAttribute("d"), path);
            return path;
        }

        path.Dispose();
        return null;
    }

    private void FillAndStroke(Graphics g, GraphicsPath path, SvgStyle style)
    {
        if (!string.Equals(style.Fill, "none", StringComparison.OrdinalIgnoreCase) &&
            !string.Equals(style.Fill, "transparent", StringComparison.OrdinalIgnoreCase))
        {
            float alpha = Clamp01(style.Opacity * style.FillOpacity);
            using (Brush br = CreateBrush(style.Fill, path.GetBounds(), alpha))
            {
                if (br != null) g.FillPath(br, path);
            }
        }

        if (!string.Equals(style.Stroke, "none", StringComparison.OrdinalIgnoreCase) &&
            !string.Equals(style.Stroke, "transparent", StringComparison.OrdinalIgnoreCase) &&
            style.StrokeWidth > 0f)
        {
            float alpha = Clamp01(style.Opacity * style.StrokeOpacity);
            Color sc = ParseColor(style.Stroke, Color.Black);
            sc = Color.FromArgb(ClampByte((int)Math.Round(sc.A * alpha)), sc.R, sc.G, sc.B);
            using (Pen pen = new Pen(sc, style.StrokeWidth))
            {
                pen.StartCap = style.LineCap;
                pen.EndCap = style.LineCap;
                pen.LineJoin = style.LineJoin;
                g.DrawPath(pen, path);
            }
        }
    }

    private Brush CreateBrush(string fill, RectangleF bounds, float alpha)
    {
        Match m = Regex.Match(fill, @"^url\(\s*#([^)]+)\s*\)$");
        if (m.Success)
        {
            SvgLinearGradient lg;
            if (_gradients.TryGetValue(m.Groups[1].Value.Trim(), out lg) && lg.Stops.Count > 0)
            {
                PointF p1, p2;
                if (lg.UserSpaceOnUse)
                {
                    p1 = new PointF(lg.X1, lg.Y1);
                    p2 = new PointF(lg.X2, lg.Y2);
                    if (lg.HasRotate)
                    {
                        p1 = RotatePoint(p1, lg.RotateDeg, lg.RotateCx, lg.RotateCy);
                        p2 = RotatePoint(p2, lg.RotateDeg, lg.RotateCx, lg.RotateCy);
                    }
                }
                else
                {
                    float x1 = lg.X1, y1 = lg.Y1, x2 = lg.X2, y2 = lg.Y2;
                    if (lg.HasRotate)
                    {
                        PointF rp1 = RotatePoint(new PointF(x1, y1), lg.RotateDeg, lg.RotateCx, lg.RotateCy);
                        PointF rp2 = RotatePoint(new PointF(x2, y2), lg.RotateDeg, lg.RotateCx, lg.RotateCy);
                        x1 = rp1.X; y1 = rp1.Y; x2 = rp2.X; y2 = rp2.Y;
                    }
                    p1 = new PointF(bounds.X + x1 * bounds.Width, bounds.Y + y1 * bounds.Height);
                    p2 = new PointF(bounds.X + x2 * bounds.Width, bounds.Y + y2 * bounds.Height);
                }

                if (Math.Abs(p1.X - p2.X) < 0.0001f && Math.Abs(p1.Y - p2.Y) < 0.0001f)
                    p2 = new PointF(p1.X + 1f, p1.Y);

                // GDI+ LinearGradientBrush 預設為 Tile（重複平鋪），超出 [p1, p2] 的旋轉邊角會突變回起/終點色；
                // 將線段兩端各延伸 10 倍並用 ColorBlend 固定兩端純色，以模擬 SVG 預設的 spreadMethod="pad"。
                float dx = p2.X - p1.X;
                float dy = p2.Y - p1.Y;
                float pad = 10f;
                float total = 1f + 2f * pad;
                PointF ep1 = new PointF(p1.X - dx * pad, p1.Y - dy * pad);
                PointF ep2 = new PointF(p2.X + dx * pad, p2.Y + dy * pad);

                Color first = WithAlpha(lg.Stops[0].Color, alpha);
                Color last = WithAlpha(lg.Stops[lg.Stops.Count - 1].Color, alpha);
                LinearGradientBrush lgb = new LinearGradientBrush(ep1, ep2, first, last);

                int n = lg.Stops.Count;
                ColorBlend cb = new ColorBlend(n + 2);
                cb.Positions[0] = 0f;
                cb.Colors[0] = first;
                for (int i = 0; i < n; i++)
                {
                    cb.Positions[i + 1] = (pad + lg.Stops[i].Offset) / total;
                    cb.Colors[i + 1] = WithAlpha(lg.Stops[i].Color, alpha);
                }
                cb.Positions[n + 1] = 1f;
                cb.Colors[n + 1] = last;
                lgb.InterpolationColors = cb;
                return lgb;
            }
        }

        Color c = ParseColor(fill, Color.Black);
        return new SolidBrush(WithAlpha(c, alpha));
    }

    private static SvgStyle ApplyStyle(XmlElement el, SvgStyle parent)
    {
        SvgStyle s = parent.Clone();
        string v;
        if (HasAttr(el, "fill", out v)) s.Fill = v;
        if (HasAttr(el, "stroke", out v)) s.Stroke = v;
        if (HasAttr(el, "stroke-width", out v)) s.StrokeWidth = ParseFloatStr(v, s.StrokeWidth);
        if (HasAttr(el, "opacity", out v)) s.Opacity *= Clamp01(ParseFloatStr(v, 1f));
        if (HasAttr(el, "fill-opacity", out v)) s.FillOpacity = Clamp01(ParseFloatStr(v, 1f));
        if (HasAttr(el, "stroke-opacity", out v)) s.StrokeOpacity = Clamp01(ParseFloatStr(v, 1f));
        if (HasAttr(el, "stroke-linecap", out v))
        {
            if (v == "round") s.LineCap = LineCap.Round;
            else if (v == "square") s.LineCap = LineCap.Square;
            else s.LineCap = LineCap.Flat;
        }
        if (HasAttr(el, "stroke-linejoin", out v))
        {
            if (v == "round") s.LineJoin = LineJoin.Round;
            else if (v == "bevel") s.LineJoin = LineJoin.Bevel;
            else s.LineJoin = LineJoin.Miter;
        }
        return s;
    }

    private static void ParseSvgPathData(string d, GraphicsPath path)
    {
        if (string.IsNullOrEmpty(d)) return;
        MatchCollection tokens = Regex.Matches(d, @"[MmLlHhVvCcQqZz]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?");
        int idx = 0;
        char cmd = '\0';
        PointF cur = new PointF(0, 0);
        PointF start = new PointF(0, 0);

        while (idx < tokens.Count)
        {
            string tok = tokens[idx].Value;
            if (char.IsLetter(tok[0]))
            {
                cmd = tok[0];
                idx++;
                if (cmd == 'Z' || cmd == 'z')
                {
                    path.CloseFigure();
                    cur = start;
                }
                continue;
            }

            switch (cmd)
            {
                case 'M':
                case 'm':
                {
                    float x = ReadFloat(tokens, ref idx);
                    float y = ReadFloat(tokens, ref idx);
                    if (cmd == 'm') { x += cur.X; y += cur.Y; }
                    path.StartFigure();
                    cur = new PointF(x, y);
                    start = cur;
                    cmd = (cmd == 'm') ? 'l' : 'L';
                    break;
                }
                case 'L':
                case 'l':
                {
                    float x = ReadFloat(tokens, ref idx);
                    float y = ReadFloat(tokens, ref idx);
                    if (cmd == 'l') { x += cur.X; y += cur.Y; }
                    PointF next = new PointF(x, y);
                    path.AddLine(cur, next);
                    cur = next;
                    break;
                }
                case 'H':
                case 'h':
                {
                    float x = ReadFloat(tokens, ref idx);
                    if (cmd == 'h') x += cur.X;
                    PointF next = new PointF(x, cur.Y);
                    path.AddLine(cur, next);
                    cur = next;
                    break;
                }
                case 'V':
                case 'v':
                {
                    float y = ReadFloat(tokens, ref idx);
                    if (cmd == 'v') y += cur.Y;
                    PointF next = new PointF(cur.X, y);
                    path.AddLine(cur, next);
                    cur = next;
                    break;
                }
                case 'C':
                case 'c':
                {
                    float x1 = ReadFloat(tokens, ref idx);
                    float y1 = ReadFloat(tokens, ref idx);
                    float x2 = ReadFloat(tokens, ref idx);
                    float y2 = ReadFloat(tokens, ref idx);
                    float x3 = ReadFloat(tokens, ref idx);
                    float y3 = ReadFloat(tokens, ref idx);
                    if (cmd == 'c')
                    {
                        x1 += cur.X; y1 += cur.Y;
                        x2 += cur.X; y2 += cur.Y;
                        x3 += cur.X; y3 += cur.Y;
                    }
                    PointF end = new PointF(x3, y3);
                    path.AddBezier(cur, new PointF(x1, y1), new PointF(x2, y2), end);
                    cur = end;
                    break;
                }
                case 'Q':
                case 'q':
                {
                    float x1 = ReadFloat(tokens, ref idx);
                    float y1 = ReadFloat(tokens, ref idx);
                    float x2 = ReadFloat(tokens, ref idx);
                    float y2 = ReadFloat(tokens, ref idx);
                    if (cmd == 'q')
                    {
                        x1 += cur.X; y1 += cur.Y;
                        x2 += cur.X; y2 += cur.Y;
                    }
                    PointF end = new PointF(x2, y2);
                    PointF c1 = new PointF(cur.X + 2f / 3f * (x1 - cur.X), cur.Y + 2f / 3f * (y1 - cur.Y));
                    PointF c2 = new PointF(end.X + 2f / 3f * (x1 - end.X), end.Y + 2f / 3f * (y1 - end.Y));
                    path.AddBezier(cur, c1, c2, end);
                    cur = end;
                    break;
                }
                default:
                    idx++;
                    break;
            }
        }
    }

    private static float ReadFloat(MatchCollection tokens, ref int idx)
    {
        if (idx >= tokens.Count) return 0f;
        float v = ParseFloatStr(tokens[idx].Value, 0f);
        idx++;
        return v;
    }

    private static PointF RotatePoint(PointF p, float deg, float cx, float cy)
    {
        double rad = deg * Math.PI / 180.0;
        double cos = Math.Cos(rad);
        double sin = Math.Sin(rad);
        double dx = p.X - cx;
        double dy = p.Y - cy;
        return new PointF((float)(cx + dx * cos - dy * sin), (float)(cy + dx * sin + dy * cos));
    }

    private static Color WithAlpha(Color c, float alpha)
    {
        return Color.FromArgb(ClampByte((int)Math.Round(c.A * Clamp01(alpha))), c.R, c.G, c.B);
    }

    private static Color ParseColor(string s, Color fallback)
    {
        if (string.IsNullOrEmpty(s)) return fallback;
        s = s.Trim();
        try { return ColorTranslator.FromHtml(s); } catch { return fallback; }
    }

    private static bool HasAttr(XmlElement el, string name, out string val)
    {
        val = el.GetAttribute(name);
        return !string.IsNullOrEmpty(val);
    }

    private static float ParseFloatAttr(XmlElement el, string name, float def)
    {
        string v = el.GetAttribute(name);
        return string.IsNullOrEmpty(v) ? def : ParseFloatStr(v, def);
    }

    private static float ParsePercentOrFloat(string s, float def)
    {
        if (string.IsNullOrEmpty(s)) return def;
        s = s.Trim();
        if (s.EndsWith("%"))
            return ParseFloatStr(s.Substring(0, s.Length - 1), def * 100f) / 100f;
        return ParseFloatStr(s, def);
    }

    private static float ParseFloatStr(string s, float def)
    {
        if (string.IsNullOrEmpty(s)) return def;
        s = s.Trim();
        if (s.EndsWith("px", StringComparison.OrdinalIgnoreCase))
            s = s.Substring(0, s.Length - 2);
        float v;
        return float.TryParse(s, NumberStyles.Float, CultureInfo.InvariantCulture, out v) ? v : def;
    }

    private static float[] ParseNumbers(string s)
    {
        if (string.IsNullOrEmpty(s)) return new float[0];
        MatchCollection mc = Regex.Matches(s, @"[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?");
        float[] arr = new float[mc.Count];
        for (int i = 0; i < mc.Count; i++)
            arr[i] = ParseFloatStr(mc[i].Value, 0f);
        return arr;
    }

    private static float Clamp01(float v) { return v < 0f ? 0f : (v > 1f ? 1f : v); }
    private static int ClampByte(int v) { return v < 0 ? 0 : (v > 255 ? 255 : v); }
}
