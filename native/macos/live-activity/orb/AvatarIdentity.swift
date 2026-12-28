import Foundation

/// Deterministic avatar identity (Telegram-style gradient + initials).
///
/// Uses FNV-1a over the slug's UTF-8 — Swift's `Hasher` is seed-randomized
/// per launch, which would reshuffle every avatar on restart.
public enum AvatarIdentity {
    /// Gradient color pairs as sRGB components (top, bottom). Kept as raw
    /// tuples so GamutCore stays SwiftUI-free; views map them to `Color`.
    public struct GradientPair: Sendable, Equatable {
        public let top: (Double, Double, Double)
        public let bottom: (Double, Double, Double)

        public static func == (lhs: GradientPair, rhs: GradientPair) -> Bool {
            lhs.top == rhs.top && lhs.bottom == rhs.bottom
        }
    }

    /// Telegram-ish palette: red, orange, violet, green, cyan, blue, pink,
    /// sea green.
    public static let palette: [GradientPair] = [
        GradientPair(top: (1.00, 0.57, 0.45), bottom: (0.87, 0.30, 0.32)),
        GradientPair(top: (1.00, 0.80, 0.40), bottom: (0.90, 0.55, 0.19)),
        GradientPair(top: (0.71, 0.60, 0.98), bottom: (0.47, 0.35, 0.86)),
        GradientPair(top: (0.55, 0.85, 0.51), bottom: (0.27, 0.65, 0.35)),
        GradientPair(top: (0.45, 0.85, 0.90), bottom: (0.18, 0.60, 0.74)),
        GradientPair(top: (0.42, 0.70, 0.99), bottom: (0.20, 0.44, 0.88)),
        GradientPair(top: (0.99, 0.58, 0.75), bottom: (0.85, 0.32, 0.55)),
        GradientPair(top: (0.44, 0.83, 0.72), bottom: (0.16, 0.60, 0.53)),
    ]

    public static func paletteIndex(for slug: String) -> Int {
        // FNV-1a 64-bit.
        var hash: UInt64 = 0xcbf2_9ce4_8422_2325
        for byte in slug.utf8 {
            hash ^= UInt64(byte)
            hash = hash &* 0x0000_0100_0000_01B3
        }
        return Int(hash % UInt64(palette.count))
    }

    public static func gradient(for slug: String) -> GradientPair {
        palette[paletteIndex(for: slug)]
    }

    /// First letters of the first two words; single word → its first two
    /// characters; empty → "?". Grapheme-safe, uppercased.
    public static func initials(for name: String) -> String {
        let words = name.split(whereSeparator: { $0.isWhitespace })
        if words.count >= 2 {
            return "\(words[0].prefix(1))\(words[1].prefix(1))".uppercased()
        }
        if let word = words.first {
            return word.prefix(2).uppercased()
        }
        return "?"
    }
}
