import Foundation

/// Persisted IDs stay strings so a future server value survives decoding and caching.
public struct AgentAvatar: Sendable, Codable, Equatable, Hashable {
    public var color: String?
    public var shape: String?

    public init(color: String? = nil, shape: String? = nil) {
        self.color = color
        self.shape = shape
    }

    public var colorway: OrbColorway? { OrbColorway.all.first { $0.id == color } }
    public var orbShape: OrbShape? { shape.flatMap(OrbShape.init(rawValue:)) }
    public var isSupported: Bool { colorway != nil && orbShape != nil }
}

public enum AgentAvatarState: String, Sendable, CaseIterable, Codable {
    case idle, working, done, sleeping
    case needsInput = "needs-input"

}

/// Port of SuperAgent v0.5.40 avatar-orbs.ts, including the persisted Brown/Rust IDs.
public struct OrbColorway: Sendable, Equatable, Identifiable {
    public let id: String
    public let label: String
    public let core: UInt32
    public let rim: UInt32
    public let hold: Double
    public var faceA: UInt32 { Self.mix(core, rim, amount: 0.1) }
    public var faceB: UInt32 { Self.mix(rim, core, amount: 0.05) }

    private static func mix(_ from: UInt32, _ to: UInt32, amount: Double) -> UInt32 {
        [16, 8, 0].reduce(0) { value, shift in
            let a = Double((from >> shift) & 255)
            let b = Double((to >> shift) & 255)
            return value | (UInt32((a + (b - a) * amount).rounded()) << shift)
        }
    }

    /// Web `DEFAULT_ORBS`, in hash-selection order. Duos are explicit choices only.
    public static let defaults: [Self] = [
        .init(id: "tonal-red", label: "Red", core: 0xFA8274, rim: 0xDE0223, hold: 34),
        .init(id: "tonal-orange", label: "Orange", core: 0xFCA864, rim: 0xEA490C, hold: 34),
        .init(id: "tonal-amber", label: "Amber", core: 0xFFD065, rim: 0xF28307, hold: 34),
        .init(id: "tonal-green", label: "Green", core: 0x98E844, rim: 0x0DA13B, hold: 34),
        .init(id: "tonal-forest", label: "Forest", core: 0x0B953D, rim: 0x005521, hold: 34),
        .init(id: "tonal-teal", label: "Teal", core: 0x3BE4D9, rim: 0x14868D, hold: 34),
        .init(id: "tonal-blue", label: "Blue", core: 0x9CCEFC, rim: 0x2B79FA, hold: 34),
        .init(id: "tonal-cobalt", label: "Cobalt", core: 0x4890FC, rim: 0x1834DE, hold: 30),
        .init(id: "tonal-purple", label: "Purple", core: 0xC39EFB, rim: 0x7A1FFD, hold: 34),
        .init(id: "tonal-blush", label: "Blush", core: 0xFDC4E5, rim: 0xFB67C5, hold: 34),
        .init(id: "tonal-pink", label: "Pink", core: 0xFDA0D1, rim: 0xF11898, hold: 34),
        .init(id: "tonal-brown", label: "Rust", core: 0xEC7622, rim: 0x7D3B0A, hold: 34),
        .init(id: "tonal-chocolate", label: "Brown", core: 0xC08A5A, rim: 0x4E2C14, hold: 34),
        .init(id: "tonal-white", label: "White", core: 0xFFFFFF, rim: 0xC2BEBA, hold: 34),
        .init(id: "tonal-grey", label: "Grey", core: 0xC9C5C2, rim: 0x5F5D5C, hold: 34),
        .init(id: "tonal-black", label: "Black", core: 0x5C5050, rim: 0x151212, hold: 34),
    ]

    public static let all: [Self] = defaults + [
        .init(id: "duo-red-amber", label: "Red / Amber", core: 0xFFD065, rim: 0xDE0223, hold: 28),
        .init(id: "duo-green-amber", label: "Green / Amber", core: 0xFFD065, rim: 0x0DA13B, hold: 28),
        .init(id: "duo-forest-teal", label: "Forest / Teal", core: 0x3BE4D9, rim: 0x005521, hold: 28),
        .init(id: "duo-teal-blush", label: "Teal / Blush", core: 0xFDC4E5, rim: 0x14868D, hold: 28),
        .init(id: "duo-blue-amber", label: "Blue / Amber", core: 0xFFD065, rim: 0x2B79FA, hold: 28),
        .init(id: "duo-cobalt-teal", label: "Cobalt / Teal", core: 0x3BE4D9, rim: 0x1834DE, hold: 28),
        .init(id: "duo-pink-blue", label: "Pink / Blue", core: 0x9CCEFC, rim: 0xF11898, hold: 28),
        .init(id: "duo-brown-amber", label: "Rust / Amber", core: 0xFFD065, rim: 0x7D3B0A, hold: 28),
    ]
}

public enum OrbShape: String, Sendable, CaseIterable, Codable {
    case circle, squircle, triangle, diamond, hexagon, pill, arch, bloom
    public var label: String { rawValue.capitalized }
}

extension AvatarIdentity {
    /// Same UTF-16 FNV-1a + Murmur finalizer as web's orbRestingPhi.
    public static func restingPhi(for slug: String) -> Double {
        var hash: UInt32 = 2_166_136_261
        for unit in (slug + ":gaze").utf16 {
            hash = (hash ^ UInt32(unit)) &* 16_777_619
        }
        hash ^= hash >> 16
        hash = hash &* 0x85ebca6b
        hash ^= hash >> 13
        hash = hash &* 0xc2b2ae35
        hash ^= hash >> 16
        return Double(hash % 300) - 240
    }
}
