import Foundation

// Direct port of orb-states.ts / orb-working.ts at SuperAgent cc5ac84.
// Time in the frame functions is seconds; the animation controller uses milliseconds.
struct OrbDot: Equatable, Codable {
    var x: Double
    var y: Double
    var size: Double
    var opacity: Double
}

struct OrbFrame: Equatable, Codable {
    var phi: Double
    var distance = 1.0
    var faceScale = 1.0
    var faceOpacity = 1.0
    var scale = 1.0
    var scaleX = 1.0
    var scaleY = 1.0
    var jump = 0.0
    var opacity = 1.0
    var blink = 1.0
    var glow = 1.0
    var glowOpacity = 1.0
    var saturation = 1.0
    var dots: [OrbDot] = []

    static func idle(_ t: Double, phi: Double) -> Self {
        var f = Self(phi: phi)
        let glances = [0.0, 60, -110, 70, -50, 200]
        let step = Int(floor(t / 2.2))
        let from = glances[Int(OrbMath.mod(Double(step), 6))]
        let to = glances[Int(OrbMath.mod(Double(step + 1), 6))]
        f.phi = phi + from + OrbMath.shortest(from, to) * OrbMath.ease(OrbMath.segment(OrbMath.mod(t, 2.2), 1.5, 2.1))
        f.blink = OrbMath.blink(OrbMath.mod(t, 5.3), 3.1)
        return f
    }

    static func sleeping(_ t: Double) -> Self {
        var f = Self(phi: 90)
        let breath = sin(2 * .pi * t / 4), light = 0.5 + 0.5 * breath
        f.distance = 0.7; f.blink = 0.25
        f.scaleY = 1 + 0.035 * breath; f.scaleX = 1 - 0.02 * breath
        f.glowOpacity = 0.25 + 0.6 * light; f.glow = 0.82 + 0.18 * light
        f.saturation = 0.85
        return f
    }

    static func done(_ t: Double) -> Self {
        var f = Self(phi: 90)
        if t < 0.3 {
            f.distance = OrbMath.lerp(-0.25, 0.55, OrbMath.ease(OrbMath.segment(t, 0, 0.3)))
        } else if t < 1 {
            f.distance = OrbMath.keys(t, [[0.3, 0.55], [0.7, -0.35], [1, -0.25]])[0]
        } else { f.distance = -0.25 + 0.04 * sin((t - 1) * 1.1) }
        f.glow = t < 1.1 ? 1 + 0.2 * OrbMath.bump(t, 0.55, 0.4) + 0.08 * OrbMath.segment(t, 0.5, 1.1) : 1.08
        f.blink = t < 1.4 ? OrbMath.keys(t, [[0.6, 1], [0.75, 0.45], [1, 0.45], [1.3, 1]])[0] : OrbMath.blink(OrbMath.mod(t, 6), 4.5)
        return f
    }

    static func needsInput(_ t: Double) -> Self {
        let x = OrbMath.mod(t, 3.6)
        let press = OrbMath.tap(x, 0.05) + OrbMath.tap(x, 0.33)
        let hop = OrbMath.keys(x - 0.75, [
            [0, 1, 1, 0], [0.18, 1.1, 0.86, 0], [0.3, 0.93, 1.1, -0.08], [0.5, 1, 1, -0.24],
            [0.68, 0.95, 1.06, 0], [0.78, 1.1, 0.87, 0], [0.92, 1, 1, 0], [1.08, 1, 1.02, -0.1],
            [1.22, 1, 1, 0], [1.3, 1.05, 0.93, 0], [1.45, 1, 1, 0],
        ])
        var f = Self(phi: -90)
        f.scaleX = hop[0]; f.scaleY = hop[1]; f.jump = hop[2]
        f.scale = 1 + 0.09 * press; f.glow = 1 + 0.3 * press; f.faceScale = 1.1
        f.distance = 0.05 + 1.4 * -f.jump; f.blink = OrbMath.blink(x, 3.1)
        return f
    }

    static func working(_ x: Double, diameter: Double, phi: Double) -> Self {
        var f = Self(phi: phi)
        let unit = max(0.2, 7.0 / 26 + (diameter - 27) * (1 - 7.0 / 26) / (150 - 27))
        let face = diameter * 0.5, dot = 26 * unit, gap = 35 * unit, amplitude = 10 * unit
        if x < 0.5 {
            f.distance = OrbMath.lerp(1, 0, OrbMath.ease(OrbMath.segment(x, 0, 0.5)))
        } else if x < 5 {
            f.distance = 0; f.faceOpacity = 0
            let shrink = OrbMath.ease(OrbMath.segment(x, 0.5, 1.1))
            if x < 4.4 {
                f.scale = OrbMath.lerp(1, 0.2, shrink)
                f.opacity = 1 - OrbMath.segment(shrink, 0.55, 1)
            } else {
                f.scale = OrbMath.lerp(0.2, 1, OrbMath.back(OrbMath.segment(x, 4.4, 5)))
                f.opacity = OrbMath.segment(x, 4.4, 4.6)
            }
            let middle = x < 4.4 ? OrbMath.lerp(face, dot, shrink) : OrbMath.lerp(dot, face, OrbMath.ease(OrbMath.segment(x, 4.4, 5)))
            let spread = x < 4 ? OrbMath.back(OrbMath.segment(x, 1.1, 1.45)) : 1 - OrbMath.ease(OrbMath.segment(x, 4, 4.4))
            f.dots = (-1...1).enumerated().map { i, side in
                let u = OrbMath.mod(x * 1.6 - Double(i) * 0.16, 1)
                let bounce = u < 0.42 ? -amplitude * sin(.pi * u / 0.42) : 0
                return OrbDot(x: Double(side) * gap * spread, y: x > 1.45 && x < 4 ? bounce : 0,
                              size: side == 0 ? middle : dot, opacity: side == 0 ? 1 : OrbMath.clamp(spread * 3))
            }
        } else {
            f.distance = OrbMath.lerp(0, 1, OrbMath.ease(OrbMath.segment(x, 5, 5.5)))
            f.blink = OrbMath.blink(x, 5.3)
        }
        return f
    }

    static func still(_ state: AgentAvatarState, phi: Double) -> Self {
        switch state {
        case .sleeping: sleeping(0)
        case .done: done(2)
        case .needsInput: needsInput(0)
        case .idle, .working: Self(phi: phi)
        }
    }

    static func blend(_ from: Self, _ to: Self, _ k: Double) -> Self {
        var f = to
        for key in numeric { f[keyPath: key] = OrbMath.lerp(from[keyPath: key], to[keyPath: key], k) }
        f.phi = from.phi + OrbMath.shortest(from.phi, to.phi) * k
        return f
    }

    private static var numeric: [WritableKeyPath<Self, Double>] { [
        \.distance, \.faceScale, \.faceOpacity, \.scale, \.scaleX, \.scaleY, \.jump,
        \.opacity, \.blink, \.glow, \.glowOpacity, \.saturation,
    ] }
}

enum OrbMath {
    static func clamp(_ x: Double) -> Double { max(0, min(1, x)) }
    static func lerp(_ a: Double, _ b: Double, _ t: Double) -> Double { a + (b - a) * t }
    static func segment(_ x: Double, _ a: Double, _ b: Double) -> Double { clamp((x - a) / (b - a)) }
    static func mod(_ x: Double, _ m: Double) -> Double { (x.truncatingRemainder(dividingBy: m) + m).truncatingRemainder(dividingBy: m) }
    static func shortest(_ a: Double, _ b: Double) -> Double { mod(b - a + 180, 360) - 180 }
    static func bump(_ x: Double, _ center: Double, _ width: Double) -> Double { max(0, 1 - abs(x - center) / width) }
    static func blink(_ x: Double, _ center: Double) -> Double { 1 - 0.9 * bump(x, center, 0.09) }
    static func ease(_ x: Double) -> Double {
        let t = clamp(x)
        return t < 0.5 ? 4 * t * t * t : 1 - pow(-2 * t + 2, 3) / 2
    }
    static func back(_ x: Double) -> Double {
        let t = clamp(x)
        return 1 + 2.70158 * pow(t - 1, 3) + 1.70158 * pow(t - 1, 2)
    }
    static func keys(_ x: Double, _ rows: [[Double]]) -> [Double] {
        if x <= rows[0][0] { return Array(rows[0].dropFirst()) }
        for i in 1..<rows.count where x <= rows[i][0] {
            let a = rows[i - 1], b = rows[i], k = ease((x - a[0]) / (b[0] - a[0]))
            return (1..<a.count).map { lerp(a[$0], b[$0], k) }
        }
        return Array(rows[rows.count - 1].dropFirst())
    }
    static func tap(_ x: Double, _ at: Double) -> Double {
        if x < at { return 0 }
        if x < at + 0.06 { return (x - at) / 0.06 }
        if x < at + 0.24 { return 1 - (x - at - 0.06) / 0.18 }
        return 0
    }
    static func bezier(_ controls: [Double], _ x: Double) -> Double {
        if x <= 0 { return 0 }; if x >= 1 { return 1 }
        func sample(_ a: Double, _ b: Double, _ t: Double) -> Double {
            3 * a * t * pow(1 - t, 2) + 3 * b * t * t * (1 - t) + t * t * t
        }
        var low = 0.0, high = 1.0
        for _ in 0..<24 {
            let mid = (low + high) / 2
            if sample(controls[0], controls[2], mid) < x { low = mid } else { high = mid }
        }
        return sample(controls[1], controls[3], (low + high) / 2)
    }
}
