import type { ApiAgent } from '@shared/lib/types/api'
import { orbRestingPhi } from '@renderer/components/agents/agent-avatar/agent-avatar'
import { avatarSource, orbGround, ORB_ON_GROUND_FILL } from '@renderer/components/agents/agent-avatar/avatar-source'
import { orbSvg, svgToPng } from '@renderer/components/agents/agent-avatar/orb-image'

export type AppIconAgent = Pick<ApiAgent, 'slug' | 'avatar'>

/** Square, and inside the bounds app platforms take (Slack's are 512–2000px). */
const ICON_SIZE = 1024

/**
 * The agent's avatar as an app icon, for any provider's app: the orb at rest
 * on a pale wash of its rim (`orbGround`, shared with its face in a stack of
 * people), so every colourway (the black one too) stands off the background
 * it is shown on. As the SVG the PNG is made from, `size` px square.
 */
export function agentAppIconSvg(agent: AppIconAgent, size = ICON_SIZE): string {
  if (!agent.avatar) throw new Error('This agent has no avatar')
  const { orb, shape } = avatarSource(agent.avatar)
  return orbSvg({ orb, shape, restingPhi: orbRestingPhi(agent.slug), size, fill: ORB_ON_GROUND_FILL, background: orbGround(orb) })
}

/** The app icon as the PNG a provider takes. */
export async function agentAppIcon(agent: AppIconAgent): Promise<Blob> {
  return svgToPng(agentAppIconSvg(agent), ICON_SIZE)
}

/** The agent's app icon as a base64 PNG, to send to the host (which uploads it to an app a directory created). */
export async function agentAppIconBase64(agent: AppIconAgent): Promise<string> {
  return pngBase64(new Uint8Array(await (await agentAppIcon(agent)).arrayBuffer()))
}

export function pngBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(binary)
}
