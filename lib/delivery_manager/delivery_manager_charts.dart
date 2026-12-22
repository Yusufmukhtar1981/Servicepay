import 'dart:math' as math;
import 'package:flutter/material.dart';

class DeliveryChartSegment {
  const DeliveryChartSegment({
    required this.label,
    required this.value,
    required this.color,
  });
  final String label;
  final double value;
  final Color color;
}

class DeliveryEmptyChart extends StatelessWidget {
  const DeliveryEmptyChart({super.key, required this.message});
  final String message;

  @override
  Widget build(BuildContext context) {
    return Container(
      height: 170,
      width: double.infinity,
      alignment: Alignment.center,
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        color: const Color(0xFFF8FBF9),
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: const Color(0xFFDCE8E2)),
      ),
      child: Text(
        message,
        textAlign: TextAlign.center,
        style: const TextStyle(fontSize: 12.5, color: Color(0xFF516B60)),
      ),
    );
  }
}

class DeliveryGroupedBarChart extends StatelessWidget {
  const DeliveryGroupedBarChart({
    super.key,
    required this.series,
    required this.keys,
    required this.labels,
    required this.colors,
    this.isMoney = false,
  });

  final List<Map<String, dynamic>> series;
  final List<String> keys;
  final List<String> labels;
  final List<Color> colors;
  final bool isMoney;

  @override
  Widget build(BuildContext context) {
    final bool hasAny = series.any(
      (s) => keys.any((k) => ((s[k] as num?)?.toDouble() ?? 0) > 0),
    );
    if (series.isEmpty || !hasAny) {
      return const DeliveryEmptyChart(
        message: 'No recorded database activity for this date range yet.',
      );
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        SizedBox(
          height: 190,
          width: double.infinity,
          child: CustomPaint(
            painter: _GroupedBarPainter(
              series: series,
              keys: keys,
              colors: colors,
              isMoney: isMoney,
            ),
          ),
        ),
        const SizedBox(height: 8),
        Wrap(
          spacing: 14,
          runSpacing: 6,
          children: List<Widget>.generate(keys.length, (i) {
            return Row(
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[
                Container(
                  width: 10,
                  height: 10,
                  decoration: BoxDecoration(
                    color: colors[i],
                    borderRadius: BorderRadius.circular(3),
                  ),
                ),
                const SizedBox(width: 6),
                Text(
                  labels[i],
                  style: const TextStyle(fontSize: 11.5, color: Color(0xFF516B60)),
                ),
              ],
            );
          }),
        ),
      ],
    );
  }
}

class _GroupedBarPainter extends CustomPainter {
  _GroupedBarPainter({
    required this.series,
    required this.keys,
    required this.colors,
    required this.isMoney,
  });

  final List<Map<String, dynamic>> series;
  final List<String> keys;
  final List<Color> colors;
  final bool isMoney;

  @override
  void paint(Canvas canvas, Size size) {
    const double padL = 46;
    const double padR = 10;
    const double padT = 12;
    const double padB = 26;
    final double plotW = math.max(10, size.width - padL - padR);
    final double plotH = math.max(10, size.height - padT - padB);

    double maxVal = 1;
    for (final s in series) {
      for (final k in keys) {
        final v = (s[k] as num?)?.toDouble() ?? 0;
        if (v > maxVal) maxVal = v;
      }
    }

    final Paint gridPaint = Paint()
      ..color = const Color(0xFFE6EFEA)
      ..strokeWidth = 1;

    for (int i = 0; i <= 4; i++) {
      final double y = padT + plotH * (i / 4);
      canvas.drawLine(Offset(padL, y), Offset(size.width - padR, y), gridPaint);
      final double v = maxVal * (1 - i / 4);
      final String lbl = isMoney
          ? (v >= 1000 ? '₦${(v / 1000).toStringAsFixed(0)}k' : '₦${v.round()}')
          : '${v.round()}';
      final TextPainter tp = TextPainter(
        text: TextSpan(
          text: lbl,
          style: const TextStyle(fontSize: 9.5, color: Color(0xFF647B70)),
        ),
        textDirection: TextDirection.ltr,
      )..layout();
      tp.paint(canvas, Offset(padL - tp.width - 5, y - tp.height / 2));
    }

    final List<Map<String, dynamic>> visible =
        series.length > 14 ? series.sublist(series.length - 14) : series;
    final double stepX = plotW / math.max(1, visible.length);
    final double groupW = math.min(28, stepX * 0.72);
    final double barW = math.max(3, (groupW / keys.length) - 2);
    final int skip = math.max(1, (visible.length / 6).ceil());

    for (int i = 0; i < visible.length; i++) {
      final s = visible[i];
      final double cx = padL + i * stepX + stepX / 2;
      for (int ki = 0; ki < keys.length; ki++) {
        final double v = (s[keys[ki]] as num?)?.toDouble() ?? 0;
        final double bh = (v / maxVal) * plotH;
        final double x = cx - groupW / 2 + ki * (barW + 2);
        final RRect rr = RRect.fromRectAndRadius(
          Rect.fromLTWH(x, padT + plotH - bh, barW, bh),
          const Radius.circular(3),
        );
        canvas.drawRRect(rr, Paint()..color = colors[ki]);
      }
      if (i % skip == 0 || i == visible.length - 1) {
        final String rawDate = (s['date'] ?? '').toString();
        final String shortLbl =
            rawDate.length >= 10 ? rawDate.substring(5, 10) : rawDate;
        final TextPainter tp = TextPainter(
          text: TextSpan(
            text: shortLbl,
            style: const TextStyle(fontSize: 9.5, color: Color(0xFF647B70)),
          ),
          textDirection: TextDirection.ltr,
        )..layout();
        tp.paint(canvas, Offset(cx - tp.width / 2, size.height - 16));
      }
    }
  }

  @override
  bool shouldRepaint(covariant _GroupedBarPainter oldDelegate) =>
      oldDelegate.series != series;
}

class DeliveryAreaTrendChart extends StatelessWidget {
  const DeliveryAreaTrendChart({
    super.key,
    required this.series,
    required this.key1,
    required this.key2,
    required this.label1,
    required this.label2,
    this.color1 = const Color(0xFF0B6E4F),
    this.color2 = const Color(0xFF2563EB),
  });

  final List<Map<String, dynamic>> series;
  final String key1;
  final String key2;
  final String label1;
  final String label2;
  final Color color1;
  final Color color2;

  @override
  Widget build(BuildContext context) {
    final bool hasAny = series.any(
      (s) =>
          ((s[key1] as num?)?.toDouble() ?? 0) > 0 ||
          ((s[key2] as num?)?.toDouble() ?? 0) > 0,
    );
    if (series.isEmpty || !hasAny) {
      return const DeliveryEmptyChart(
        message: 'No revenue recorded for this date range yet.',
      );
    }
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        SizedBox(
          height: 190,
          width: double.infinity,
          child: CustomPaint(
            painter: _AreaTrendPainter(
              series: series,
              key1: key1,
              key2: key2,
              color1: color1,
              color2: color2,
            ),
          ),
        ),
        const SizedBox(height: 8),
        Wrap(
          spacing: 14,
          children: <Widget>[
            _legendDot(color1, label1),
            _legendDot(color2, label2),
          ],
        ),
      ],
    );
  }

  Widget _legendDot(Color c, String t) => Row(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Container(
            width: 10,
            height: 10,
            decoration: BoxDecoration(color: c, borderRadius: BorderRadius.circular(3)),
          ),
          const SizedBox(width: 6),
          Text(t, style: const TextStyle(fontSize: 11.5, color: Color(0xFF516B60))),
        ],
      );
}

class _AreaTrendPainter extends CustomPainter {
  _AreaTrendPainter({
    required this.series,
    required this.key1,
    required this.key2,
    required this.color1,
    required this.color2,
  });

  final List<Map<String, dynamic>> series;
  final String key1;
  final String key2;
  final Color color1;
  final Color color2;

  @override
  void paint(Canvas canvas, Size size) {
    const double padL = 48;
    const double padR = 12;
    const double padT = 12;
    const double padB = 26;
    final double plotW = math.max(10, size.width - padL - padR);
    final double plotH = math.max(10, size.height - padT - padB);

    final List<Map<String, dynamic>> vis =
        series.length > 16 ? series.sublist(series.length - 16) : series;
    double maxVal = 1;
    for (final s in vis) {
      maxVal = math.max(maxVal, (s[key1] as num?)?.toDouble() ?? 0);
      maxVal = math.max(maxVal, (s[key2] as num?)?.toDouble() ?? 0);
    }

    final Paint gridPaint = Paint()
      ..color = const Color(0xFFE6EFEA)
      ..strokeWidth = 1;
    for (int i = 0; i <= 4; i++) {
      final double y = padT + plotH * (i / 4);
      canvas.drawLine(Offset(padL, y), Offset(size.width - padR, y), gridPaint);
      final double v = maxVal * (1 - i / 4);
      final String lbl =
          v >= 1000 ? '₦${(v / 1000).toStringAsFixed(0)}k' : '₦${v.round()}';
      final TextPainter tp = TextPainter(
        text: TextSpan(
          text: lbl,
          style: const TextStyle(fontSize: 9.5, color: Color(0xFF647B70)),
        ),
        textDirection: TextDirection.ltr,
      )..layout();
      tp.paint(canvas, Offset(padL - tp.width - 5, y - tp.height / 2));
    }

    double xFor(int i) =>
        padL + (vis.length == 1 ? plotW / 2 : (i / (vis.length - 1)) * plotW);
    double yFor(double v) => padT + plotH - (v / maxVal) * plotH;

    final Path p1 = Path();
    final Path area = Path();
    final Path p2 = Path();

    for (int i = 0; i < vis.length; i++) {
      final double x = xFor(i);
      final double y1 = yFor((vis[i][key1] as num?)?.toDouble() ?? 0);
      final double y2 = yFor((vis[i][key2] as num?)?.toDouble() ?? 0);
      if (i == 0) {
        p1.moveTo(x, y1);
        area.moveTo(x, padT + plotH);
        area.lineTo(x, y1);
        p2.moveTo(x, y2);
      } else {
        p1.lineTo(x, y1);
        area.lineTo(x, y1);
        p2.lineTo(x, y2);
      }
    }
    area.lineTo(xFor(vis.length - 1), padT + plotH);
    area.close();

    canvas.drawPath(area, Paint()..color = color1.withValues(alpha: 0.12));
    canvas.drawPath(
      p1,
      Paint()
        ..color = color1
        ..style = PaintingStyle.stroke
        ..strokeWidth = 2.4,
    );
    canvas.drawPath(
      p2,
      Paint()
        ..color = color2
        ..style = PaintingStyle.stroke
        ..strokeWidth = 2.0,
    );

    final int skip = math.max(1, (vis.length / 6).ceil());
    for (int i = 0; i < vis.length; i++) {
      final double x = xFor(i);
      canvas.drawCircle(
        Offset(x, yFor((vis[i][key1] as num?)?.toDouble() ?? 0)),
        3.2,
        Paint()..color = color1,
      );
      canvas.drawCircle(
        Offset(x, yFor((vis[i][key2] as num?)?.toDouble() ?? 0)),
        3.0,
        Paint()..color = color2,
      );
      if (i % skip == 0 || i == vis.length - 1) {
        final String rawDate = (vis[i]['date'] ?? '').toString();
        final String shortLbl =
            rawDate.length >= 10 ? rawDate.substring(5, 10) : rawDate;
        final TextPainter tp = TextPainter(
          text: TextSpan(
            text: shortLbl,
            style: const TextStyle(fontSize: 9.5, color: Color(0xFF647B70)),
          ),
          textDirection: TextDirection.ltr,
        )..layout();
        tp.paint(canvas, Offset(x - tp.width / 2, size.height - 16));
      }
    }
  }

  @override
  bool shouldRepaint(covariant _AreaTrendPainter oldDelegate) =>
      oldDelegate.series != series;
}

class DeliveryDonutChart extends StatelessWidget {
  const DeliveryDonutChart({
    super.key,
    required this.segments,
    required this.centerLabel,
  });

  final List<DeliveryChartSegment> segments;
  final String centerLabel;

  @override
  Widget build(BuildContext context) {
    final double total = segments.fold<double>(0, (s, x) => s + x.value);
    if (total <= 0) {
      return const DeliveryEmptyChart(
        message: 'No deliveries in this period yet.',
      );
    }
    return LayoutBuilder(
      builder: (context, constraints) {
        final bool stack = constraints.maxWidth < 340;
        final Widget ring = SizedBox(
          width: 156,
          height: 156,
          child: CustomPaint(
            painter: _DonutPainter(segments: segments, total: total),
            child: Center(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: <Widget>[
                  Text(
                    total.round().toString(),
                    style: const TextStyle(
                      fontSize: 20,
                      fontWeight: FontWeight.w800,
                      color: Color(0xFF073B2A),
                    ),
                  ),
                  Text(
                    centerLabel,
                    style: const TextStyle(
                      fontSize: 10.5,
                      color: Color(0xFF516B60),
                    ),
                  ),
                ],
              ),
            ),
          ),
        );
        final Widget legend = Column(
          mainAxisSize: MainAxisSize.min,
          children: segments.map((seg) {
            final int pct = ((seg.value / total) * 100).round();
            return Padding(
              padding: const EdgeInsets.symmetric(vertical: 3),
              child: Row(
                children: <Widget>[
                  Container(
                    width: 9,
                    height: 9,
                    decoration: BoxDecoration(
                      color: seg.color,
                      borderRadius: BorderRadius.circular(3),
                    ),
                  ),
                  const SizedBox(width: 7),
                  Expanded(
                    child: Text(
                      seg.label,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(fontSize: 12, color: Color(0xFF334E42)),
                    ),
                  ),
                  Text(
                    '${seg.value.round()} ($pct%)',
                    style: const TextStyle(
                      fontSize: 12,
                      fontWeight: FontWeight.w700,
                      color: Color(0xFF073B2A),
                    ),
                  ),
                ],
              ),
            );
          }).toList(),
        );
        if (stack) {
          return Column(children: <Widget>[ring, const SizedBox(height: 12), legend]);
        }
        return Row(
          children: <Widget>[ring, const SizedBox(width: 14), Expanded(child: legend)],
        );
      },
    );
  }
}

class _DonutPainter extends CustomPainter {
  _DonutPainter({required this.segments, required this.total});
  final List<DeliveryChartSegment> segments;
  final double total;

  @override
  void paint(Canvas canvas, Size size) {
    final Rect rect = Rect.fromCircle(
      center: Offset(size.width / 2, size.height / 2),
      radius: math.min(size.width, size.height) / 2 - 14,
    );
    double startAngle = -math.pi / 2;
    for (final seg in segments) {
      if (seg.value <= 0) continue;
      final double sweep = (seg.value / total) * 2 * math.pi;
      canvas.drawArc(
        rect,
        startAngle,
        sweep,
        false,
        Paint()
          ..color = seg.color
          ..style = PaintingStyle.stroke
          ..strokeWidth = 20,
      );
      startAngle += sweep;
    }
  }

  @override
  bool shouldRepaint(covariant _DonutPainter oldDelegate) =>
      oldDelegate.total != total;
}

class DeliveryHorizontalBarChart extends StatelessWidget {
  const DeliveryHorizontalBarChart({
    super.key,
    required this.items,
    this.barColor = const Color(0xFF0B6E4F),
  });

  final List<Map<String, dynamic>> items;
  final Color barColor;

  @override
  Widget build(BuildContext context) {
    if (items.isEmpty) {
      return const DeliveryEmptyChart(
        message: 'No office riders recorded yet.',
      );
    }
    final List<Map<String, dynamic>> top = items.take(6).toList();
    double maxVal = 1;
    for (final item in top) {
      final v = ((item['value'] as num?)?.toDouble() ?? 0);
      if (v > maxVal) maxVal = v;
    }
    return Column(
      children: top.map((item) {
        final double val = (item['value'] as num?)?.toDouble() ?? 0;
        final double frac = (val / maxVal).clamp(0.0, 1.0);
        return Padding(
          padding: const EdgeInsets.only(bottom: 10),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Row(
                mainAxisAlignment: MainAxisAlignment.spaceBetween,
                children: <Widget>[
                  Expanded(
                    child: Text(
                      (item['label'] ?? 'Rider').toString(),
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        fontSize: 12.2,
                        fontWeight: FontWeight.w700,
                        color: Color(0xFF073B2A),
                      ),
                    ),
                  ),
                  const SizedBox(width: 8),
                  Text(
                    (item['sub'] ?? '').toString(),
                    style: const TextStyle(fontSize: 11.5, color: Color(0xFF516B60)),
                  ),
                ],
              ),
              const SizedBox(height: 4),
              ClipRRect(
                borderRadius: BorderRadius.circular(99),
                child: LinearProgressIndicator(
                  value: val > 0 ? math.max(0.04, frac) : 0,
                  minHeight: 8,
                  backgroundColor: const Color(0xFFEAF2EE),
                  valueColor: AlwaysStoppedAnimation<Color>(barColor),
                ),
              ),
            ],
          ),
        );
      }).toList(),
    );
  }
}
