import AgentMonitorBarCore
import SwiftUI

struct HarnessIconView: View {
    let agentKey: String
    var size: CGFloat = 14

    init(provider: QuotaProvider, size: CGFloat = 14) {
        self.agentKey = provider.rawValue
        self.size = size
    }

    init(agentType: String, size: CGFloat = 14) {
        self.agentKey = agentType
        self.size = size
    }

    var body: some View {
        Group {
            switch agentKey {
            case "claude", "claude_code":
                ClaudeCodeIconShape()
                    .fill(Color(red: 0.851, green: 0.467, blue: 0.341), style: FillStyle(eoFill: true))
            case "codex":
                CodexIconShape()
                    .fill(InstrumentConsoleTheme.text, style: FillStyle(eoFill: true))
            case "antigravity":
                AntigravityIconShape()
                    .fill(InstrumentConsoleTheme.text, style: FillStyle(eoFill: true))
            default:
                Image(systemName: "terminal")
                    .resizable()
                    .scaledToFit()
                    .foregroundStyle(InstrumentConsoleTheme.textMuted)
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

private struct ClaudeCodeIconShape: Shape {
    func path(in rect: CGRect) -> Path {
        let sx = rect.width / 24.0
        let sy = rect.height / 24.0
        func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
            CGPoint(x: rect.minX + x * sx, y: rect.minY + y * sy)
        }

        var path = Path()
        path.move(to: pt(20.998, 10.949))
        path.addLine(to: pt(24.0, 10.949))
        path.addLine(to: pt(24.0, 14.051))
        path.addLine(to: pt(21.0, 14.051))
        path.addLine(to: pt(21.0, 17.079))
        path.addLine(to: pt(19.513, 17.079))
        path.addLine(to: pt(19.513, 20.0))
        path.addLine(to: pt(18.0, 20.0))
        path.addLine(to: pt(18.0, 17.079))
        path.addLine(to: pt(16.513, 17.079))
        path.addLine(to: pt(16.513, 20.0))
        path.addLine(to: pt(15.0, 20.0))
        path.addLine(to: pt(15.0, 17.079))
        path.addLine(to: pt(9.0, 17.079))
        path.addLine(to: pt(9.0, 20.0))
        path.addLine(to: pt(7.488, 20.0))
        path.addLine(to: pt(7.488, 17.079))
        path.addLine(to: pt(6.0, 17.079))
        path.addLine(to: pt(6.0, 20.0))
        path.addLine(to: pt(4.487, 20.0))
        path.addLine(to: pt(4.487, 17.079))
        path.addLine(to: pt(3.0, 17.079))
        path.addLine(to: pt(3.0, 14.050))
        path.addLine(to: pt(0.0, 14.050))
        path.addLine(to: pt(0.0, 10.950))
        path.addLine(to: pt(3.0, 10.950))
        path.addLine(to: pt(3.0, 5.0))
        path.addLine(to: pt(20.998, 5.0))
        path.closeSubpath()

        path.addRect(CGRect(x: rect.minX + 6.0 * sx, y: rect.minY + 8.102 * sy, width: 1.488 * sx, height: 2.847 * sy))
        path.addRect(CGRect(x: rect.minX + 16.51 * sx, y: rect.minY + 8.102 * sy, width: 1.49 * sx, height: 2.847 * sy))
        return path
    }
}

private struct CodexIconShape: Shape {
    func path(in rect: CGRect) -> Path {
        let sx = rect.width / 24.0
        let sy = rect.height / 24.0
        func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
            CGPoint(x: rect.minX + x * sx, y: rect.minY + y * sy)
        }

        var path = Path()
        path.move(to: pt(8.086, 0.457))
        path.addCurve(to: pt(11.132, 0.042), control1: pt(9.049, 0.061), control2: pt(10.098, -0.082))
        path.addCurve(to: pt(14.696, 1.742), control1: pt(12.465, 0.195), control2: pt(13.653, 0.762))
        path.addCurve(to: pt(14.803, 1.771), control1: pt(14.725, 1.769), control2: pt(14.765, 1.780))
        path.addCurve(to: pt(18.864, 2.137), control1: pt(16.211, 1.425), control2: pt(17.565, 1.547))
        path.addLine(to: pt(18.927, 2.167))
        path.addLine(to: pt(19.081, 2.243))
        path.addCurve(to: pt(21.999, 5.441), control1: pt(20.438, 2.946), control2: pt(21.411, 4.013))
        path.addCurve(to: pt(22.420, 7.567), control1: pt(22.277, 6.120), control2: pt(22.417, 6.829))
        path.addCurve(to: pt(22.240, 9.198), control1: pt(22.440, 8.117), control2: pt(22.379, 8.666))
        path.addCurve(to: pt(22.280, 9.353), control1: pt(22.226, 9.253), control2: pt(22.241, 9.312))
        path.addCurve(to: pt(23.858, 12.244), control1: pt(23.066, 10.150), control2: pt(23.613, 11.152))
        path.addCurve(to: pt(22.675, 17.384), control1: pt(24.243, 14.145), control2: pt(23.848, 15.859))
        path.addLine(to: pt(22.493, 17.604))
        path.addCurve(to: pt(19.559, 19.455), control1: pt(21.716, 18.494), control2: pt(20.696, 19.137))
        path.addCurve(to: pt(19.451, 19.557), control1: pt(19.509, 19.470), control2: pt(19.468, 19.508))
        path.addCurve(to: pt(18.464, 21.549), control1: pt(19.196, 20.293), control2: pt(18.940, 20.921))
        path.addCurve(to: pt(13.516, 24.000), control1: pt(17.265, 23.131), control2: pt(15.502, 24.011))
        path.addCurve(to: pt(9.306, 22.264), control1: pt(11.933, 23.992), control2: pt(10.530, 23.413))
        path.addCurve(to: pt(9.166, 22.232), control1: pt(9.268, 22.229), control2: pt(9.215, 22.217))
        path.addCurve(to: pt(7.562, 22.417), control1: pt(8.648, 22.399), control2: pt(8.126, 22.423))
        path.addCurve(to: pt(4.967, 21.795), control1: pt(6.661, 22.410), control2: pt(5.773, 22.197))
        path.addCurve(to: pt(2.821, 20.014), control1: pt(4.123, 21.376), control2: pt(3.388, 20.766))
        path.addCurve(to: pt(2.270, 19.193), control1: pt(2.618, 19.745), control2: pt(2.417, 19.492))
        path.addCurve(to: pt(1.775, 17.910), control1: pt(2.067, 18.781), control2: pt(1.902, 18.352))
        path.addCurve(to: pt(1.758, 14.846), control1: pt(1.509, 16.907), control2: pt(1.503, 15.852))
        path.addCurve(to: pt(1.766, 14.772), control1: pt(1.766, 14.822), control2: pt(1.769, 14.797))
        path.addCurve(to: pt(1.729, 14.708), control1: pt(1.761, 14.747), control2: pt(1.748, 14.725))
        path.addCurve(to: pt(0.349, 12.506), control1: pt(1.113, 14.084), control2: pt(0.641, 13.333))
        path.addCurve(to: pt(0.016, 10.917), control1: pt(0.155, 11.997), control2: pt(0.043, 11.461))
        path.addCurve(to: pt(0.204, 8.785), control1: pt(-0.032, 10.201), control2: pt(0.031, 9.482))
        path.addCurve(to: pt(2.781, 5.292), control1: pt(0.654, 7.301), control2: pt(1.513, 6.137))
        path.addCurve(to: pt(3.583, 4.854), control1: pt(3.063, 5.104), control2: pt(3.331, 4.958))
        path.addCurve(to: pt(4.444, 4.550), control1: pt(3.869, 4.734), control2: pt(4.156, 4.634))
        path.addCurve(to: pt(4.531, 4.463), control1: pt(4.486, 4.538), control2: pt(4.519, 4.505))
        path.addCurve(to: pt(5.635, 2.310), control1: pt(4.749, 3.678), control2: pt(5.125, 2.945))
        path.addCurve(to: pt(8.086, 0.457), control1: pt(6.315, 1.464), control2: pt(7.132, 0.846))
        path.closeSubpath()

        path.move(to: pt(7.282, 8.307))
        path.addCurve(to: pt(6.125, 7.992), control1: pt(7.049, 7.900), control2: pt(6.531, 7.759))
        path.addCurve(to: pt(5.809, 9.149), control1: pt(5.718, 8.224), control2: pt(5.576, 8.742))
        path.addLine(to: pt(7.503, 12.114))
        path.addLine(to: pt(5.815, 14.962))
        path.addCurve(to: pt(6.131, 16.094), control1: pt(5.600, 15.363), control2: pt(5.739, 15.862))
        path.addCurve(to: pt(7.275, 15.826), control1: pt(6.522, 16.326), control2: pt(7.027, 16.207))
        path.addLine(to: pt(9.215, 12.554))
        path.addCurve(to: pt(9.222, 11.700), control1: pt(9.371, 12.291), control2: pt(9.373, 11.965))
        path.addLine(to: pt(7.282, 8.307))
        path.closeSubpath()

        path.move(to: pt(12.728, 14.547))
        path.addCurve(to: pt(11.929, 15.395), control1: pt(12.279, 14.574), control2: pt(11.929, 14.945))
        path.addCurve(to: pt(12.728, 16.242), control1: pt(11.929, 15.844), control2: pt(12.279, 16.215))
        path.addLine(to: pt(17.576, 16.242))
        path.addCurve(to: pt(18.384, 15.394), control1: pt(18.028, 16.220), control2: pt(18.384, 15.847))
        path.addCurve(to: pt(17.576, 14.546), control1: pt(18.384, 14.941), control2: pt(18.028, 14.568))
        path.addLine(to: pt(12.728, 14.546))
        path.closeSubpath()
        return path
    }
}

private struct AntigravityIconShape: Shape {
    func path(in rect: CGRect) -> Path {
        let sx = rect.width / 180.0
        let sy = rect.height / 180.0
        func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
            CGPoint(x: rect.minX + x * sx, y: rect.minY + y * sy)
        }

        var path = Path()
        path.move(to: pt(144.248, 149.062))
        path.addCurve(to: pt(152.685, 140.625), control1: pt(151.748, 154.688), control2: pt(162.998, 150.938))
        path.addCurve(to: pt(89.8727, 28.125), control1: pt(121.748, 110.625), control2: pt(128.31, 28.125))
        path.addCurve(to: pt(27.0602, 140.625), control1: pt(51.4352, 28.125), control2: pt(57.9977, 110.625))
        path.addCurve(to: pt(35.4977, 149.062), control1: pt(15.8102, 151.875), control2: pt(27.9977, 154.688))
        path.addCurve(to: pt(89.8727, 94.6875), control1: pt(64.5602, 129.375), control2: pt(62.6852, 94.6875))
        path.addCurve(to: pt(144.248, 149.062), control1: pt(117.06, 94.6875), control2: pt(115.185, 129.375))
        path.closeSubpath()
        return path
    }
}
