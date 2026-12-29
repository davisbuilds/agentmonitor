import AgentMonitorBarCore
import AppKit

enum MenuBarIconRenderer {
    private struct BarSpec {
        let x: CGFloat
        let yTop: CGFloat
        let yBottom: CGFloat
        let width: CGFloat
        let alpha: CGFloat
    }

    // WHY: Mirror the five-bar A-arch signal geometry on the 32x32 coordinate grid in frontend/public/favicon.svg.
    private static let bars: [BarSpec] = [
        BarSpec(x: 6.0, yTop: 18.5, yBottom: 25.5, width: 2.6, alpha: 0.72),
        BarSpec(x: 11.0, yTop: 11.0, yBottom: 21.5, width: 2.6, alpha: 0.90),
        BarSpec(x: 16.0, yTop: 6.0, yBottom: 18.5, width: 2.9, alpha: 1.0),
        BarSpec(x: 21.0, yTop: 11.0, yBottom: 21.5, width: 2.6, alpha: 0.90),
        BarSpec(x: 26.0, yTop: 18.5, yBottom: 25.5, width: 2.6, alpha: 0.72),
    ]

    static func makeImage(attention: MenuBarAttentionLevel) -> NSImage {
        let size = NSSize(width: 18, height: 18)
        let image = NSImage(size: size, flipped: true) { rect in
            guard let context = NSGraphicsContext.current?.cgContext else {
                return false
            }

            let scaleX = rect.width / 32.0
            let scaleY = rect.height / 32.0
            let effectiveDark = NSAppearance.currentDrawing().bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            let baseColor: NSColor = attention == .none
                ? .black
                : (effectiveDark ? .white : .black)

            context.setLineCap(.round)
            for bar in bars {
                context.setStrokeColor(baseColor.withAlphaComponent(bar.alpha).cgColor)
                context.setLineWidth(bar.width * scaleX)
                context.move(to: CGPoint(x: bar.x * scaleX, y: bar.yTop * scaleY))
                context.addLine(to: CGPoint(x: bar.x * scaleX, y: bar.yBottom * scaleY))
                context.strokePath()
            }

            if let dotColor = dotNSColor(for: attention) {
                let dotDiameter: CGFloat = 5.4
                let dotRect = CGRect(
                    x: rect.width - dotDiameter - 0.3,
                    y: rect.height - dotDiameter - 0.3,
                    width: dotDiameter,
                    height: dotDiameter
                )
                let haloRect = dotRect.insetBy(dx: -1.1, dy: -1.1)
                context.setBlendMode(.clear)
                context.fillEllipse(in: haloRect)
                context.setBlendMode(.normal)
                context.setFillColor(dotColor.cgColor)
                context.fillEllipse(in: dotRect)
            }
            return true
        }
        // WHY: Use template rendering when no colored dot is drawn so macOS adapts automatically to any menu bar vibrancy.
        image.isTemplate = (attention == .none)
        return image
    }

    private static func dotNSColor(for attention: MenuBarAttentionLevel) -> NSColor? {
        switch attention {
        case .none:
            nil
        case .active:
            NSColor(srgbRed: 0.0000, green: 0.6713, blue: 0.9310, alpha: 1.0)
        case .warn:
            NSColor(srgbRed: 0.9053, green: 0.7129, blue: 0.2615, alpha: 1.0)
        case .danger:
            NSColor(srgbRed: 0.9436, green: 0.3038, blue: 0.2990, alpha: 1.0)
        }
    }
}
