import { scoped } from '../execution-scope'
import { RemoteHealthCache } from './remote-health-cache'
export { RemoteHealthCache as DropboxHealthCache } from './remote-health-cache'
export const dropboxHealthCache = scoped(() => new RemoteHealthCache())
