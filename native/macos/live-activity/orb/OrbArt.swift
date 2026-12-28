import SwiftUI

/// Layer-for-layer port of orb-avatar.tsx and orb-painter.ts. All dimensions
/// are on the same 240-unit artboard; transforms are applied in CSS order.
struct OrbArt: View {
    let colors: OrbColorway
    let shape: OrbShape
    let size: Double
    let frame: OrbFrame
    /// Off, only the body is drawn: the outer shape without its inner face.
    var showsFace = true

    private var outline: OrbOutline { OrbOutline(shape: shape) }
    private var shaped: Bool { shape != .circle }
    private var pose: OrbShapePose { OrbShapePose(shape: shape, frame: frame, size: size, hold: colors.hold) }

    var body: some View {
        ZStack {
            bodyLayers
                .clipShape(outline)
                .compositingGroup()
                .scaleEffect(x: frame.scale * frame.scaleX, y: frame.scale * frame.scaleY,
                             anchor: UnitPoint(x: 0.5, y: 0.88))
                .offset(y: frame.jump * size)
                .saturation(frame.saturation)
                .opacity(frame.opacity)
            ForEach(Array(frame.dots.enumerated()), id: \.offset) { _, dot in
                // Web caches dot paths at half-point sizes, while the gradient
                // continues to occupy the dot's actual (unrounded) box.
                Rectangle().fill(cssGradient(angle: frame.phi + 225, start: 0.2, end: 0.85))
                    .frame(width: dot.size, height: dot.size)
                    .clipShape(OrbOutline(shape: shape, pathSize: (dot.size * 2).rounded() / 2))
                    .opacity(dot.opacity)
                    .offset(x: dot.x, y: dot.y)
            }
        }
        .frame(width: size, height: size)
    }

    private var bodyLayers: some View {
        ZStack {
            // Web paints an unshaped background, then clips the body once.
            // Filling the outline here as well double-antialiases its edge.
            Rectangle().fill(Color(rgb: colors.rim))
            Circle().fill(RadialGradient(stops: [
                .init(color: Color(rgb: colors.core), location: 0),
                .init(color: Color(rgb: colors.core), location: colors.hold / 100),
                .init(color: Color(rgb: colors.core).opacity(0), location: 1),
            ], center: .center, startRadius: 0, endRadius: size * 0.475))
                .frame(width: size * 0.95, height: size * 0.95)
                .scaleEffect(frame.glow)
                .offset(x: pose.glowX, y: pose.glowY)
                .opacity((shaped ? 0.3 : 1) * frame.glowOpacity)
            if shaped {
                outline.fill(Color(rgb: colors.core))
                    .scaleEffect(pose.formScale * frame.glow)
                    .offset(x: pose.glowX, y: pose.glowY)
                    .blur(radius: size * 20 / 240)
                    .opacity(frame.glowOpacity)
            }
            if showsFace {
                face
                    .scaleEffect(frame.faceScale * 0.5)
                    .rotationEffect(.degrees(-pose.faceTurn))
                    .scaleEffect(x: 1, y: pose.squash)
                    .rotationEffect(.degrees(pose.faceTurn))
                    .offset(x: pose.faceX, y: pose.faceY)
                    .opacity(frame.faceOpacity)
            }
        }
        .frame(width: size, height: size)
    }

    var face: some View {
        ZStack {
            Rectangle().fill(cssGradient(angle: 135, start: 0.25, end: 0.75))
                .frame(width: size * 1.5, height: size * 1.5)
                .rotationEffect(.degrees(pose.faceTurn))
            if shaped {
                outline.fill(Color(rgb: colors.faceA))
                    // Match the web's inset: 0 highlight. Otherwise ZStack
                    // expands this flexible shape to the gradient's 150% box.
                    .frame(width: size, height: size)
                    .scaleEffect(0.62)
                    .offset(x: pose.highlightX, y: pose.highlightY)
                    .blur(radius: size * 26 / 240)
            }
        }
        .frame(width: size, height: size)
        .clipShape(outline)
        .compositingGroup()
        .scaleEffect(x: 1, y: frame.blink)
    }

    /// CSS angles start at up and increase clockwise. A square's gradient
    /// line reaches the projections of its corners (CSS's "magic corners").
    private func cssGradient(angle: Double, start: Double, end: Double) -> some ShapeStyle {
        let a = angle * .pi / 180, dx = sin(a), dy = -cos(a)
        let half = (abs(dx) + abs(dy)) / 2
        // CSS interpolates these hex stops in sRGB. SwiftUI's default
        // perceptual interpolation shifts the intermediate face/dot colours.
        return .linearGradient(Gradient(stops: [
            .init(color: Color(rgb: colors.faceA), location: start),
            .init(color: Color(rgb: colors.faceB), location: end),
        ]).colorSpace(.device), startPoint: UnitPoint(x: 0.5 - dx * half, y: 0.5 - dy * half),
           endPoint: UnitPoint(x: 0.5 + dx * half, y: 0.5 + dy * half))
    }
}

struct OrbShapePose: Codable {
    var faceX: Double
    var faceY: Double
    var glowX: Double
    var glowY: Double
    var highlightX: Double
    var highlightY: Double
    var squash: Double
    var faceTurn: Double
    var formScale: Double

    init(shape: OrbShape, frame: OrbFrame, size: Double, hold: Double) {
        let a = frame.phi * .pi / 180, fx = cos(a), fy = sin(a), half = size / 2
        let along = 0.5 * OrbOutline.reach(shape, phi: a) * 0.97
        let k = 0.35 + 0.65 * OrbMath.clamp(frame.distance)
        faceX = fx * frame.distance * along * half; faceY = fy * frame.distance * along * half
        glowX = 0.26 * k * (-fy - fx) * half; glowY = 0.26 * k * (fx - fy) * half
        highlightX = 0.36 * (fx + fy) * half; highlightY = 0.36 * (fy - fx) * half
        squash = shape == .circle ? 1 : 1 - 0.14 * min(1, abs(frame.distance))
        faceTurn = frame.phi + 90; formScale = 0.5 + hold * 0.006
    }
}

extension Color {
    init(rgb: UInt32) {
        self.init(.sRGB, red: Double((rgb >> 16) & 255) / 255,
                  green: Double((rgb >> 8) & 255) / 255, blue: Double(rgb & 255) / 255, opacity: 1)
    }
}
