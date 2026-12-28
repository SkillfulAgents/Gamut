import SwiftUI

/// Geometry ported from web v0.5.40 orb-shapes.ts. Cache the sampled paths,
/// rather than recomputing hundreds of trigonometric points per frame.
struct OrbOutline: Shape {
    let shape: OrbShape
    var pathSize: Double? = nil

    func path(in rect: CGRect) -> Path {
        var path = Path()
        let points = Self.outlines[shape] ?? []
        let width = pathSize ?? rect.width, height = pathSize ?? rect.height
        path.addLines(points.map {
            CGPoint(x: ((($0.x + 1) * width / 2) * 100).rounded() / 100 + rect.minX,
                    y: ((($0.y + 1) * height / 2) * 100).rounded() / 100 + rect.minY)
        })
        path.closeSubpath()
        return path
    }

    static func reach(_ shape: OrbShape, phi: Double) -> Double {
        let points = outlines[shape] ?? []
        let fx = cos(phi), fy = sin(phi)
        var best = 0.0
        for i in points.indices {
            let a = points[i], b = points[(i + 1) % points.count]
            let ex = b.x - a.x, ey = b.y - a.y
            let denominator = fx * ey - fy * ex
            guard abs(denominator) > 1e-9 else { continue }
            let t = (a.x * ey - a.y * ex) / denominator
            let s = (a.x * fy - a.y * fx) / denominator
            if t > 0 && s >= 0 && s <= 1 { best = max(best, t) }
        }
        return best
    }

    static let outlines: [OrbShape: [CGPoint]] = Dictionary(
        uniqueKeysWithValues: OrbShape.allCases.map { ($0, points($0)) })

    private static func points(_ shape: OrbShape) -> [CGPoint] {
        switch shape {
        case .circle:
            return polar(128) { CGPoint(x: 0.96 * cos($0), y: 0.96 * sin($0)) }
        case .squircle:
            func signedPow(_ value: Double) -> Double {
                (value < 0 ? -1 : 1) * pow(abs(value), 2 / 4.5)
            }
            return polar(128) {
                CGPoint(x: 0.9 * signedPow(cos($0)), y: 0.9 * signedPow(sin($0)))
            }
        case .triangle: return rounded(regular(3, radius: 1.14, dy: 0.17), fraction: 0.2, segments: 14)
        case .diamond: return rounded(regular(4, radius: 1), fraction: 0.2, segments: 14)
        case .hexagon: return rounded(regular(6, radius: 1), fraction: 0.18, segments: 12)
        case .pill:
            return arc(0.36, 0, 0.6, -90, 90, 40) + arc(-0.36, 0, 0.6, 90, 270, 40)
        case .arch:
            return arc(0, -0.1, 0.82, 180, 360, 48)
                + arc(0.62, 0.72, 0.2, 0, 90, 12) + arc(-0.62, 0.72, 0.2, 90, 180, 12)
        case .bloom:
            return polar(180) {
                let r = 0.87 + 0.08 * cos(8 * $0)
                return CGPoint(x: r * cos($0), y: r * sin($0))
            }
        }
    }

    private static func polar(_ count: Int, point: (Double) -> CGPoint) -> [CGPoint] {
        (0..<count).map { point(Double($0) / Double(count) * .pi * 2) }
    }

    private static func regular(_ count: Int, radius: Double, dy: Double = 0) -> [CGPoint] {
        (0..<count).map {
            let a = (-90 + Double($0) * 360 / Double(count)) * .pi / 180
            return CGPoint(x: radius * cos(a), y: radius * sin(a) + dy)
        }
    }

    private static func arc(_ x: Double, _ y: Double, _ r: Double,
                            _ from: Double, _ to: Double, _ count: Int) -> [CGPoint] {
        (0...count).map {
            let a = (from + (to - from) * Double($0) / Double(count)) * .pi / 180
            return CGPoint(x: x + r * cos(a), y: y + r * sin(a))
        }
    }

    private static func rounded(_ vertices: [CGPoint], fraction: Double, segments: Int) -> [CGPoint] {
        vertices.indices.flatMap { i -> [CGPoint] in
            let v = vertices[i]
            let prev = vertices[(i + vertices.count - 1) % vertices.count]
            let next = vertices[(i + 1) % vertices.count]
            let a = CGPoint(x: v.x + (prev.x - v.x) * fraction, y: v.y + (prev.y - v.y) * fraction)
            let b = CGPoint(x: v.x + (next.x - v.x) * fraction, y: v.y + (next.y - v.y) * fraction)
            return (0...segments).map { k in
                let t = Double(k) / Double(segments), u = 1 - t
                return CGPoint(x: u * u * a.x + 2 * u * t * v.x + t * t * b.x,
                               y: u * u * a.y + 2 * u * t * v.y + t * t * b.y)
            }
        }
    }
}
