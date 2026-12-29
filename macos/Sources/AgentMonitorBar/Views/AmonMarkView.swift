import SwiftUI

struct AmonMarkView: View {
    var size: CGFloat = 18

    var body: some View {
        Canvas { context, canvasSize in
            let scaleX = canvasSize.width / 32.0
            let scaleY = canvasSize.height / 32.0

            let bars: [(x: CGFloat, y1: CGFloat, y2: CGFloat, w: CGFloat, color: Color)] = [
                (6, 12.5, 19.5, 2.4, InstrumentConsoleTheme.text.opacity(0.4)),
                (11, 9.25, 22.75, 2.4, InstrumentConsoleTheme.text.opacity(0.88)),
                (16, 6.75, 25.25, 2.6, InstrumentConsoleTheme.accent),
                (21, 9.25, 22.75, 2.4, InstrumentConsoleTheme.text.opacity(0.88)),
                (26, 12.5, 19.5, 2.4, InstrumentConsoleTheme.text.opacity(0.4)),
            ]

            for bar in bars {
                var path = Path()
                path.move(to: CGPoint(x: bar.x * scaleX, y: bar.y1 * scaleY))
                path.addLine(to: CGPoint(x: bar.x * scaleX, y: bar.y2 * scaleY))
                context.stroke(
                    path,
                    with: .color(bar.color),
                    style: StrokeStyle(lineWidth: bar.w * scaleX, lineCap: .round)
                )
            }
        }
        .frame(width: size, height: size)
        .background(
            RoundedRectangle(cornerRadius: size * 0.23)
                .fill(InstrumentConsoleTheme.canvas)
                .overlay(
                    RoundedRectangle(cornerRadius: size * 0.23)
                        .stroke(InstrumentConsoleTheme.lineStrong, lineWidth: 1)
                )
        )
    }
}
