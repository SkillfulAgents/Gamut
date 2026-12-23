import { MemoryStick } from 'lucide-react'
import { defineTrayResident } from '../tray-resident'
import { ResourcesTrayContent } from '../resources-tray-content'

declare module '../tray-resident' {
  interface TrayUtilityTargets {
    resources: null
  }
}

export default defineTrayResident({
  id: 'resources',
  label: 'Resources',
  Icon: MemoryStick,
  Panel: ResourcesTrayContent,
})
