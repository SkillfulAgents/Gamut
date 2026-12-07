import type { ProviderName } from './base-account-provider'

export interface Provider {
  slug: string
  displayName: string
  icon: string
  description: string
  /** Groups the agent's connection search and its no-term index. */
  category: string
  composioSlug?: string
  nangoSlug?: string
  /**
   * Exists only through Gamut's Composio (a custom auth config on Gamut's own
   * developer app), so it is hidden on a local Composio key.
   */
  platformOnly?: true
  /**
   * Not offered in the directory, the agent's service search, or the chat
   * card's Connect button. Arrivals and reconnects still work.
   */
  unlisted?: true
  /**
   * Connecting starts on this page (an app store listing), never from a Gamut
   * grant: its install hands the account back through `arrivalParam`.
   */
  installUrl?: string
  /** The account is named after what it is authorized for, so it cannot be renamed. */
  fixedName?: true
  /**
   * The search param an install hands the account's identity back in, on
   * /settings/connections. Connections connects it on arrival.
   */
  arrivalParam?: string
  /**
   * What the person is told, and agrees to, before this service's login opens.
   * Only for a service whose provider requires an in-product notice right
   * before its consent page (Google's). The dialog renders this field and
   * nothing else, so it has no per-service code.
   */
  connectNotice?: ConnectNotice
}

export interface NoticeLink {
  text: string
  href: string
}

/** A run of notice text, or a link inside it. */
export type NoticePart = string | NoticeLink

/**
 * A pre-connect notice: what is shown before a service's own login opens, and
 * agreed to by continuing. Google's API Services User Data Policy wants such a
 * disclosure in the app itself, prominent, timely and in context: right before
 * the consent page, not only in a privacy policy. The notice lives in the
 * catalog, next to the service it describes, so a provider with a similar rule
 * (Plaid, say) needs only this field on its entry, and no new dialog. Keep
 * every line true to the permissions the login asks for and to the privacy
 * policy: promise nothing about training, retention or deletion.
 */
export interface ConnectNotice {
  /**
   * Whose page the login continues to. Ends "You’ll sign in and confirm
   * permissions on {signInWith}’s page." and labels the button "Agree and
   * continue to {signInWith}".
   */
  signInWith: string
  /** What Gamut and its agents can see and change, with an example. */
  access: string
  /** Who else gets the data. */
  sharing: string
  /**
   * What continuing agrees to, for a service whose own API policy requires
   * saying so. Shown above the sign-in line.
   */
  terms?: readonly NoticePart[]
  /** Shown under the sign-in line: the privacy policy, and how to take the access back. */
  links: readonly NoticeLink[]
}

export const GAMUT_PRIVACY_POLICY_URL = 'https://www.gamut.so/pages/privacy-policy'

// What every Google notice shares. The demo video sent for Google's review
// shows this exact wording, so changing a word here changes what was reviewed.
const GOOGLE_LINKS: readonly NoticeLink[] = [
  { text: 'Privacy policy', href: GAMUT_PRIVACY_POLICY_URL },
  { text: 'How to disconnect and delete your data', href: 'https://www.gamut.so/docs/connections/google-data' },
]

// "This data", not "Sheets data": several logins reach past the service they are named after.
const GOOGLE_SHARING = 'Any of this data an agent needs is shared with the AI model you use and the company that provides it.'

// Connected accounts are named after their Google account.
const GOOGLE_EMAIL = 'Gamut also sees the email address of the Google account you choose.'

/**
 * The notice for a login on Google's consent page. `access` is the one
 * sentence each service states for itself: it must cover the permissions that
 * service's login asks for, so change it when those change.
 */
function googleConnectNotice(
  access: string,
  { terms }: { terms?: readonly NoticePart[] } = {},
): ConnectNotice {
  return {
    signInWith: 'Google',
    access: `${access} ${GOOGLE_EMAIL}`,
    sharing: GOOGLE_SHARING,
    ...(terms && { terms }),
    links: GOOGLE_LINKS,
  }
}

/**
 * For a Google login without wording of its own. Some of these ask for more
 * than the service itself (Maps and BigQuery ask for all of Google Cloud), so
 * it points at the list on Google's page.
 */
function genericGoogleAccess(serviceName: string): string {
  return `Gamut will get the permissions listed on Google’s page, so your agents can do things like look up or update your ${serviceName} data. Some permissions may let agents see, change or delete data in other Google services too, so check the list before you allow it.`
}

/**
 * The YouTube API Services Developer Policies ask for more than Google's
 * general ones: say that the connection uses YouTube API Services, that
 * continuing agrees to the YouTube Terms of Service, link Google's privacy
 * policy (III.A.1, III.A.2), and say how to revoke access from Google's
 * security settings (III.D.2). No deadline for deleting stored data is stated:
 * none is shipped.
 */
const YOUTUBE_TERMS: readonly NoticePart[] = [
  'This connection uses YouTube API Services. By continuing, you agree to the ',
  { text: 'YouTube Terms of Service', href: 'https://www.youtube.com/t/terms' },
  ' and ',
  { text: 'Gamut’s privacy policy', href: GAMUT_PRIVACY_POLICY_URL },
  '. The ',
  { text: 'Google Privacy Policy', href: 'https://www.google.com/policies/privacy' },
  ' also applies. You can remove Gamut’s access at any time, in Gamut or from ',
  { text: 'Google’s security settings', href: 'https://security.google.com/settings/security/permissions' },
  '.',
]

export const SUPPORTED_PROVIDERS: Provider[] = [
  // Google Workspace. Each notice's access sentence covers the permissions its
  // login asks for: Sheets, Docs and Slides ask for all of Drive, and Gmail also
  // asks for settings, contacts and profile details.
  {
    slug: 'gmail',
    displayName: 'Gmail',
    icon: 'mail',
    description: 'Google email service',
    category: 'Google Workspace',
    composioSlug: 'gmail',
    nangoSlug: 'google-mail',
    connectNotice: googleConnectNotice(
      'Gamut will be able to read, send, change and delete your email, change Gmail settings such as filters and signatures, and see your contacts and Google profile details, so your agents can do things like summarize your inbox or draft a reply.',
    ),
  },
  {
    slug: 'googlecalendar',
    displayName: 'Google Calendar',
    icon: 'calendar',
    description: 'Google calendar and scheduling',
    category: 'Google Workspace',
    composioSlug: 'googlecalendar',
    nangoSlug: 'google-calendar',
    connectNotice: googleConnectNotice(
      'Gamut will be able to see, change, share and delete your calendars and events, so your agents can do things like find a free time or book a meeting.',
    ),
  },
  {
    slug: 'googledrive',
    displayName: 'Google Drive',
    icon: 'hard-drive',
    description: 'Google cloud storage',
    category: 'Google Workspace',
    composioSlug: 'googledrive',
    nangoSlug: 'google-drive',
    connectNotice: googleConnectNotice(
      'Gamut will be able to see, create, change, share and delete all files in your Google Drive, so your agents can do things like find a document or save a report to a folder.',
    ),
  },
  {
    slug: 'googlesheets',
    displayName: 'Google Sheets',
    icon: 'table',
    description: 'Google spreadsheets',
    category: 'Google Workspace',
    composioSlug: 'googlesheets',
    nangoSlug: 'google-sheets',
    connectNotice: googleConnectNotice(
      'Gamut will be able to see, create, change and delete your spreadsheets and all other files in your Google Drive, so your agents can do things like analyze a spreadsheet or add new rows.',
    ),
  },
  {
    slug: 'googledocs',
    displayName: 'Google Docs',
    icon: 'file-text',
    description: 'Google documents',
    category: 'Google Workspace',
    composioSlug: 'googledocs',
    nangoSlug: 'google-docs',
    connectNotice: googleConnectNotice(
      'Gamut will be able to see, create, change and delete your documents and all other files in your Google Drive, so your agents can do things like summarize a document or write a first draft.',
    ),
  },
  {
    slug: 'googleslides',
    displayName: 'Google Slides',
    icon: 'presentation',
    description: 'Google presentations',
    category: 'Google Workspace',
    composioSlug: 'googleslides',
    nangoSlug: 'google-slides',
    connectNotice: googleConnectNotice(
      'Gamut will be able to see, create, change and delete your presentations and all other files in your Google Drive, so your agents can do things like build a presentation or update a slide.',
    ),
  },
  {
    slug: 'googlemeet',
    displayName: 'Google Meet',
    icon: 'video',
    description: 'Google video conferencing',
    category: 'Google Workspace',
    composioSlug: 'googlemeet',
    nangoSlug: 'google-meet',
    connectNotice: googleConnectNotice(
      'Gamut will be able to create meetings, change your meeting settings, and see meeting details such as who joined, recordings and transcripts, so your agents can do things like set up a meeting link or check who attended.',
    ),
  },
  {
    slug: 'googletasks',
    displayName: 'Google Tasks',
    icon: 'check-square',
    description: 'Google task management',
    category: 'Google Workspace',
    composioSlug: 'googletasks',
    nangoSlug: 'google-tasks',
    connectNotice: googleConnectNotice(
      'Gamut will be able to see, create, change and delete your tasks and task lists, so your agents can do things like add a to-do or list what is due this week.',
    ),
  },
  {
    slug: 'youtube',
    displayName: 'YouTube',
    icon: 'play-circle',
    description: 'Video platform',
    category: 'Google Workspace',
    composioSlug: 'youtube',
    nangoSlug: 'youtube',
    connectNotice: googleConnectNotice(
      'Gamut will be able to see and manage your YouTube channel, including uploading, changing and deleting videos, playlists, comments and captions, and seeing your channel analytics, so your agents can do things like upload a video or reply to a comment.',
      { terms: YOUTUBE_TERMS },
    ),
  },

  // Microsoft
  {
    slug: 'outlook',
    displayName: 'Outlook',
    icon: 'mail',
    description: 'Microsoft email and calendar',
    category: 'Microsoft',
    composioSlug: 'outlook',
    nangoSlug: 'outlook',
  },
  {
    slug: 'microsoft_teams',
    displayName: 'Microsoft Teams',
    icon: 'message-square',
    description: 'Microsoft team communication',
    category: 'Microsoft',
    composioSlug: 'microsoft_teams',
    nangoSlug: 'microsoft-teams',
  },

  // Communication
  {
    slug: 'slack',
    displayName: 'Slack',
    icon: 'message-square',
    description: 'Team communication platform',
    category: 'Communication',
    composioSlug: 'slack',
    nangoSlug: 'slack',
  },
  {
    slug: 'discord',
    displayName: 'Discord',
    icon: 'message-circle',
    description: 'Community chat platform',
    category: 'Communication',
    composioSlug: 'discord',
    nangoSlug: 'discord',
  },

  // Developer Tools
  {
    slug: 'github',
    displayName: 'GitHub',
    icon: 'github',
    description: 'Code repository and collaboration',
    category: 'Developer Tools',
    composioSlug: 'github',
    nangoSlug: 'github',
  },
  {
    slug: 'gitlab',
    displayName: 'GitLab',
    icon: 'git-branch',
    description: 'Code repository and CI/CD',
    category: 'Developer Tools',
    composioSlug: 'gitlab',
    nangoSlug: 'gitlab',
  },
  {
    slug: 'bitbucket',
    displayName: 'Bitbucket',
    icon: 'git-branch',
    description: 'Code repository and pipelines',
    category: 'Developer Tools',
    composioSlug: 'bitbucket',
    nangoSlug: 'bitbucket',
  },
  {
    slug: 'sentry',
    displayName: 'Sentry',
    icon: 'bug',
    description: 'Error tracking and monitoring',
    category: 'Developer Tools',
    composioSlug: 'sentry',
    nangoSlug: 'sentry',
  },

  // Project Management
  {
    slug: 'notion',
    displayName: 'Notion',
    icon: 'file-text',
    description: 'Workspace and documentation',
    category: 'Project Management',
    composioSlug: 'notion',
    nangoSlug: 'notion',
  },
  {
    slug: 'linear',
    displayName: 'Linear',
    icon: 'check-square',
    description: 'Issue tracking and project management',
    category: 'Project Management',
    composioSlug: 'linear',
    nangoSlug: 'linear',
  },
  {
    slug: 'confluence',
    displayName: 'Confluence',
    icon: 'book-open',
    description: 'Team documentation and wiki',
    category: 'Project Management',
    composioSlug: 'confluence',
    nangoSlug: 'confluence',
  },
  {
    slug: 'asana',
    displayName: 'Asana',
    icon: 'check-circle',
    description: 'Project and task management',
    category: 'Project Management',
    composioSlug: 'asana',
    nangoSlug: 'asana',
  },
  {
    slug: 'monday',
    displayName: 'Monday.com',
    icon: 'layout-grid',
    description: 'Work management platform',
    category: 'Project Management',
    composioSlug: 'monday',
    nangoSlug: 'monday',
  },
  {
    slug: 'clickup',
    displayName: 'ClickUp',
    icon: 'check-circle',
    description: 'Project management and productivity',
    category: 'Project Management',
    composioSlug: 'clickup',
    nangoSlug: 'clickup',
  },
  {
    slug: 'trello',
    displayName: 'Trello',
    icon: 'layout-grid',
    description: 'Project boards and task management',
    category: 'Project Management',
    composioSlug: 'trello',
    nangoSlug: 'trello',
  },

  // CRM & Sales
  {
    slug: 'hubspot',
    displayName: 'HubSpot',
    icon: 'users',
    description: 'CRM and marketing platform',
    category: 'CRM & Sales',
    composioSlug: 'hubspot',
    nangoSlug: 'hubspot',
  },
  {
    slug: 'salesforce',
    displayName: 'Salesforce',
    icon: 'cloud',
    description: 'CRM and sales platform',
    category: 'CRM & Sales',
    composioSlug: 'salesforce',
    nangoSlug: 'salesforce',
  },
  {
    slug: 'zendesk',
    displayName: 'Zendesk',
    icon: 'headphones',
    description: 'Customer support and ticketing',
    category: 'CRM & Sales',
    composioSlug: 'zendesk',
    nangoSlug: 'zendesk',
  },
  {
    slug: 'intercom',
    displayName: 'Intercom',
    icon: 'message-circle',
    description: 'Customer messaging platform',
    category: 'CRM & Sales',
    composioSlug: 'intercom',
    nangoSlug: 'intercom',
  },
  {
    slug: 'highlevel',
    displayName: 'HighLevel',
    icon: 'briefcase',
    description: 'CRM: contacts, conversations, calendars',
    category: 'CRM & Sales',
    composioSlug: 'highlevel',
    platformOnly: true,
  },

  // Cloud Storage & Documents
  {
    slug: 'airtable',
    displayName: 'Airtable',
    icon: 'table',
    description: 'Spreadsheet-database hybrid',
    category: 'Cloud Storage & Documents',
    composioSlug: 'airtable',
    nangoSlug: 'airtable',
  },
  {
    slug: 'dropbox',
    displayName: 'Dropbox',
    icon: 'hard-drive',
    description: 'Cloud file storage',
    category: 'Cloud Storage & Documents',
    composioSlug: 'dropbox',
    nangoSlug: 'dropbox',
  },
  {
    slug: 'box',
    displayName: 'Box',
    icon: 'box',
    description: 'Cloud content management',
    category: 'Cloud Storage & Documents',
    composioSlug: 'box',
    nangoSlug: 'box',
  },

  // Social Media
  {
    slug: 'linkedin',
    displayName: 'LinkedIn',
    icon: 'briefcase',
    description: 'Professional networking',
    category: 'Social Media',
    composioSlug: 'linkedin',
    nangoSlug: 'linkedin',
  },
  {
    slug: 'instagram',
    displayName: 'Instagram',
    icon: 'camera',
    description: 'Photo and video sharing',
    category: 'Social Media',
    composioSlug: 'instagram',
    nangoSlug: 'instagram',
  },
  {
    slug: 'twitter',
    displayName: 'X',
    icon: 'at-sign',
    description: 'Posts, timelines, and direct messages',
    category: 'Social Media',
    composioSlug: 'twitter',
    platformOnly: true,
  },

  // E-commerce
  {
    slug: 'shopify',
    displayName: 'Shopify',
    icon: 'shopping-bag',
    description: 'Online store: products, orders, customers',
    category: 'E-commerce',
    composioSlug: 'shopify',
    platformOnly: true,
    // Shopify only allows installing Gamut's app from its App Store listing (rule 2.3.1).
    installUrl: 'https://apps.shopify.com/gamut',
    fixedName: true,
    arrivalParam: 'shop',
  },

  // Finance
  {
    slug: 'stripe',
    displayName: 'Stripe',
    icon: 'credit-card',
    description: 'Payment processing',
    category: 'Finance',
    composioSlug: 'stripe',
    nangoSlug: 'stripe',
  },
  {
    slug: 'quickbooks',
    displayName: 'QuickBooks',
    icon: 'calculator',
    description: 'Accounting and bookkeeping',
    category: 'Finance',
    composioSlug: 'quickbooks',
    nangoSlug: 'quickbooks',
  },
  {
    slug: 'xero',
    displayName: 'Xero',
    icon: 'calculator',
    description: 'Accounting software',
    category: 'Finance',
    composioSlug: 'xero',
    nangoSlug: 'xero',
  },
  {
    slug: 'plaid',
    displayName: 'Plaid',
    icon: 'landmark',
    description: 'Bank accounts, balances, and transactions',
    category: 'Finance',
    // Plaid Link is not OAuth: the platform's toolkit bridge hosts it as a custom toolkit.
    composioSlug: 'custom_plaid',
    platformOnly: true,
  },

  // Marketing
  {
    slug: 'mailchimp',
    displayName: 'Mailchimp',
    icon: 'mail',
    description: 'Email marketing platform',
    category: 'Marketing',
    composioSlug: 'mailchimp',
    nangoSlug: 'mailchimp',
  },

  // Design
  {
    slug: 'figma',
    displayName: 'Figma',
    icon: 'pen-tool',
    description: 'Collaborative design tool',
    category: 'Design',
    composioSlug: 'figma',
    nangoSlug: 'figma',
  },
  {
    slug: 'canva',
    displayName: 'Canva',
    icon: 'pen-tool',
    description: 'Designs, exports, and brand templates',
    category: 'Design',
    composioSlug: 'canva',
  },

  // Scheduling & Forms
  {
    slug: 'calendly',
    displayName: 'Calendly',
    icon: 'calendar',
    description: 'Scheduling and appointments',
    category: 'Scheduling & Forms',
    composioSlug: 'calendly',
    nangoSlug: 'calendly',
  },
  {
    slug: 'typeform',
    displayName: 'Typeform',
    icon: 'file-text',
    description: 'Forms and surveys',
    category: 'Scheduling & Forms',
    composioSlug: 'typeform',
    nangoSlug: 'typeform',
  },

  // Video
  {
    slug: 'zoom',
    displayName: 'Zoom',
    icon: 'video',
    description: 'Video conferencing',
    category: 'Communication',
    composioSlug: 'zoom',
    nangoSlug: 'zoom',
  },

  // Communication — additional Composio-managed OAuth services
  {
    slug: 'aircall',
    displayName: 'Aircall',
    icon: 'phone',
    description: 'Business calls, contacts, teams, and phone numbers',
    category: 'Communication',
    composioSlug: 'aircall',
  },
  {
    slug: 'dialpad',
    displayName: 'Dialpad',
    icon: 'phone',
    description: 'Business phone, messaging, and contact center',
    category: 'Communication',
    composioSlug: 'dialpad',
  },
  {
    slug: 'discordbot',
    displayName: 'Discord Bot',
    icon: 'message-circle',
    description: 'Discord server access through a bot',
    category: 'Communication',
    composioSlug: 'discordbot',
  },
  {
    slug: 'fathom',
    displayName: 'Fathom',
    icon: 'video',
    description: 'Meeting recordings, transcripts, and summaries',
    category: 'Communication',
    composioSlug: 'fathom',
  },
  {
    slug: 'roam',
    displayName: 'Roam',
    icon: 'message-square',
    description: 'Roam HQ messaging, files, and collaboration',
    category: 'Communication',
    composioSlug: 'roam',
  },
  {
    slug: 'slackbot',
    displayName: 'Slack Bot',
    icon: 'message-square',
    description: 'Workspace search and history with messaging as a Slack bot',
    category: 'Communication',
    composioSlug: 'slackbot',
  },
  {
    slug: 'webex',
    displayName: 'Webex',
    icon: 'video',
    description: 'Meetings, messaging, and team collaboration',
    category: 'Communication',
    composioSlug: 'webex',
  },
  {
    slug: 'whatsapp',
    displayName: 'WhatsApp Business',
    icon: 'message-circle',
    description: 'Customer messaging through the WhatsApp Business API',
    category: 'Communication',
    composioSlug: 'whatsapp',
  },
  {
    slug: 'zoho_mail',
    displayName: 'Zoho Mail',
    icon: 'mail',
    description: 'Business email and mailbox management',
    category: 'Communication',
    composioSlug: 'zoho_mail',
  },

  // Hospitality — additional Composio-managed OAuth services
  {
    slug: 'apaleo',
    displayName: 'Apaleo',
    icon: 'building',
    description: 'Property management, reservations, and billing',
    category: 'Hospitality',
    composioSlug: 'apaleo',
  },

  // CRM & Sales — additional Composio-managed OAuth services
  {
    slug: 'attio',
    displayName: 'Attio',
    icon: 'users',
    description: 'Customer records, relationship data, tasks, and comments',
    category: 'CRM & Sales',
    composioSlug: 'attio',
  },
  {
    slug: 'blackbaud',
    displayName: 'Blackbaud',
    icon: 'heart',
    description: 'Nonprofit fundraising and donor management',
    category: 'CRM & Sales',
    composioSlug: 'blackbaud',
  },
  {
    slug: 'capsule_crm',
    displayName: 'Capsule CRM',
    icon: 'users',
    description: 'Customer relationships, sales pipelines, and tasks',
    category: 'CRM & Sales',
    composioSlug: 'capsule_crm',
  },
  {
    slug: 'dynamics365',
    displayName: 'Microsoft Dynamics 365',
    icon: 'users',
    description: 'Business customer records and operations',
    category: 'CRM & Sales',
    composioSlug: 'dynamics365',
  },
  {
    slug: 'gong',
    displayName: 'Gong',
    icon: 'phone',
    description: 'Sales calls, transcripts, and revenue intelligence',
    category: 'CRM & Sales',
    composioSlug: 'gong',
  },
  {
    slug: 'gorgias',
    displayName: 'Gorgias',
    icon: 'headphones',
    description: 'E-commerce support tickets and customer conversations',
    category: 'CRM & Sales',
    composioSlug: 'gorgias',
  },
  {
    slug: 'zoho',
    displayName: 'Zoho CRM',
    icon: 'users',
    description: 'Customer records, sales pipelines, and CRM workflows',
    category: 'CRM & Sales',
    composioSlug: 'zoho',
  },
  {
    slug: 'zoho_bigin',
    displayName: 'Zoho Bigin',
    icon: 'users',
    description: 'Small business sales pipelines and contacts',
    category: 'CRM & Sales',
    composioSlug: 'zoho_bigin',
  },
  {
    slug: 'zoho_desk',
    displayName: 'Zoho Desk',
    icon: 'headphones',
    description: 'Support tickets and customer service',
    category: 'CRM & Sales',
    composioSlug: 'zoho_desk',
  },

  // Project Management — additional Composio-managed OAuth services
  {
    slug: 'basecamp',
    displayName: 'Basecamp',
    icon: 'check-square',
    description: 'Projects, tasks, and team collaboration',
    category: 'Project Management',
    composioSlug: 'basecamp',
  },
  {
    slug: 'dart',
    displayName: 'Dart',
    icon: 'check-square',
    description: 'Projects, tasks, and team planning',
    category: 'Project Management',
    composioSlug: 'dart',
  },
  {
    slug: 'jira',
    displayName: 'Jira',
    icon: 'check-square',
    description: 'Issues, projects, and agile planning',
    category: 'Project Management',
    composioSlug: 'jira',
  },
  {
    slug: 'productboard',
    displayName: 'Productboard',
    icon: 'layout-grid',
    description: 'Customer feedback, features, and product roadmaps',
    category: 'Project Management',
    composioSlug: 'productboard',
  },
  {
    slug: 'wrike',
    displayName: 'Wrike',
    icon: 'check-square',
    description: 'Projects, tasks, and team workflows',
    category: 'Project Management',
    composioSlug: 'wrike',
  },

  // Cloud Storage & Documents — additional Composio-managed OAuth services
  {
    slug: 'boldsign',
    displayName: 'BoldSign',
    icon: 'pen-tool',
    description: 'Electronic signatures and document signing',
    category: 'Cloud Storage & Documents',
    composioSlug: 'boldsign',
  },

  // Scheduling & Forms — additional Composio-managed OAuth services
  {
    slug: 'cal',
    displayName: 'Cal.com',
    icon: 'calendar',
    description: 'Booking pages, availability, and scheduling',
    category: 'Scheduling & Forms',
    composioSlug: 'cal',
  },

  // Content & Marketing — additional Composio-managed OAuth services
  {
    slug: 'contentful',
    displayName: 'Contentful',
    icon: 'file-text',
    description: 'Content management and publishing',
    category: 'Content & Marketing',
    composioSlug: 'contentful',
  },
  {
    slug: 'crowdin',
    displayName: 'Crowdin',
    icon: 'languages',
    description: 'Translation and localization management',
    category: 'Content & Marketing',
    composioSlug: 'crowdin',
  },
  {
    slug: 'dub',
    displayName: 'Dub',
    icon: 'link',
    description: 'Branded short links and link analytics',
    category: 'Content & Marketing',
    composioSlug: 'dub',
  },
  {
    slug: 'googleads',
    displayName: 'Google Ads',
    icon: 'megaphone',
    description: 'Advertising campaigns and performance reporting',
    category: 'Content & Marketing',
    composioSlug: 'googleads',
    connectNotice: googleConnectNotice(genericGoogleAccess('Google Ads')),
  },
  {
    slug: 'kit',
    displayName: 'Kit',
    icon: 'mail',
    description: 'Creator email marketing and subscriber management',
    category: 'Content & Marketing',
    composioSlug: 'kit',
  },
  {
    slug: 'omnisend',
    displayName: 'Omnisend',
    icon: 'mail',
    description: 'E-commerce email and SMS marketing',
    category: 'Content & Marketing',
    composioSlug: 'omnisend',
  },
  {
    slug: 'pinterest_ads',
    displayName: 'Pinterest Ads',
    icon: 'megaphone',
    description: 'Pinterest advertising campaigns and reporting',
    category: 'Content & Marketing',
    composioSlug: 'pinterest_ads',
  },
  {
    slug: 'reddit_ads',
    displayName: 'Reddit Ads',
    icon: 'megaphone',
    description: 'Reddit advertising campaigns and account data',
    category: 'Content & Marketing',
    composioSlug: 'reddit_ads',
  },
  {
    slug: 'tiktok_ads',
    displayName: 'TikTok Ads',
    icon: 'megaphone',
    description: 'Business advertising campaigns, creatives, and reports',
    category: 'Content & Marketing',
    composioSlug: 'tiktok_ads',
  },

  // Developer Tools — additional Composio-managed OAuth services
  {
    slug: 'daytona',
    displayName: 'Daytona',
    icon: 'terminal',
    description: 'Daytona account profile',
    category: 'Developer Tools',
    composioSlug: 'daytona',
  },
  {
    slug: 'hugging_face',
    displayName: 'Hugging Face',
    icon: 'cpu',
    description: 'Hugging Face account profile',
    category: 'Developer Tools',
    composioSlug: 'hugging_face',
  },
  {
    slug: 'pagerduty',
    displayName: 'PagerDuty',
    icon: 'bell',
    description: 'Incident response and on-call operations',
    category: 'Developer Tools',
    composioSlug: 'pagerduty',
  },
  {
    slug: 'prisma',
    displayName: 'Prisma',
    icon: 'database',
    description: 'Data Platform projects, environments, and database services',
    category: 'Developer Tools',
    composioSlug: 'prisma',
  },
  {
    slug: 'stack_exchange',
    displayName: 'Stack Exchange',
    icon: 'message-circle',
    description: 'Questions, answers, and communities',
    category: 'Developer Tools',
    composioSlug: 'stack_exchange',
  },
  {
    slug: 'supabase',
    displayName: 'Supabase',
    icon: 'database',
    description: 'Supabase projects and Management API operations',
    category: 'Developer Tools',
    composioSlug: 'supabase',
  },
  {
    slug: 'wakatime',
    displayName: 'WakaTime',
    icon: 'clock',
    description: 'Coding activity, projects, and time tracking',
    category: 'Developer Tools',
    composioSlug: 'wakatime',
  },

  // Events & Ticketing — additional Composio-managed OAuth services
  {
    slug: 'eventbrite',
    displayName: 'Eventbrite',
    icon: 'ticket',
    description: 'Events, tickets, and attendee management',
    category: 'Events & Ticketing',
    composioSlug: 'eventbrite',
  },
  {
    slug: 'ticketmaster',
    displayName: 'Ticketmaster',
    icon: 'ticket',
    description: 'Event discovery and ticketing',
    category: 'Events & Ticketing',
    composioSlug: 'ticketmaster',
  },

  // Microsoft — additional Composio-managed OAuth services
  {
    slug: 'excel',
    displayName: 'Microsoft Excel',
    icon: 'table',
    description: 'Workbooks in OneDrive for Business and SharePoint',
    category: 'Microsoft',
    composioSlug: 'excel',
  },
  {
    slug: 'one_drive',
    displayName: 'OneDrive',
    icon: 'hard-drive',
    description: 'Microsoft cloud files and folders',
    category: 'Microsoft',
    composioSlug: 'one_drive',
  },
  {
    slug: 'share_point',
    displayName: 'SharePoint',
    icon: 'files',
    description: 'Team sites, documents, and lists',
    category: 'Microsoft',
    composioSlug: 'share_point',
  },

  // Personal Productivity — additional Composio-managed OAuth services
  {
    slug: 'exist',
    displayName: 'Exist',
    icon: 'bar-chart',
    description: 'Personal activity tracking and analytics',
    category: 'Personal Productivity',
    composioSlug: 'exist',
  },
  {
    slug: 'harvest',
    displayName: 'Harvest',
    icon: 'clock',
    description: 'Time tracking, projects, and invoicing',
    category: 'Personal Productivity',
    composioSlug: 'harvest',
  },
  {
    slug: 'linkhut',
    displayName: 'Linkhut',
    icon: 'bookmark',
    description: 'Bookmarks and shared links',
    category: 'Personal Productivity',
    composioSlug: 'linkhut',
  },
  {
    slug: 'pushbullet',
    displayName: 'Pushbullet',
    icon: 'bell',
    description: 'Notifications, links, and files across devices',
    category: 'Personal Productivity',
    composioSlug: 'pushbullet',
  },
  {
    slug: 'ticktick',
    displayName: 'TickTick',
    icon: 'check-square',
    description: 'Tasks, projects, and to-do lists',
    category: 'Personal Productivity',
    composioSlug: 'ticktick',
  },
  {
    slug: 'timely',
    displayName: 'Timely',
    icon: 'clock',
    description: 'Time tracking, projects, and timesheets',
    category: 'Personal Productivity',
    composioSlug: 'timely',
  },
  {
    slug: 'todoist',
    displayName: 'Todoist',
    icon: 'check-square',
    description: 'Tasks, projects, and reminders',
    category: 'Personal Productivity',
    composioSlug: 'todoist',
  },
  {
    slug: 'yandex',
    displayName: 'Yandex',
    icon: 'search',
    description: 'Yandex account profile',
    category: 'Personal Productivity',
    composioSlug: 'yandex',
  },

  // Social Media — additional Composio-managed OAuth services
  {
    slug: 'facebook',
    displayName: 'Facebook Pages',
    icon: 'message-circle',
    description: 'Facebook Pages, posts, and audience engagement',
    category: 'Social Media',
    composioSlug: 'facebook',
  },
  {
    slug: 'pinterest',
    displayName: 'Pinterest',
    icon: 'image',
    description: 'Pins, boards, and visual discovery',
    category: 'Social Media',
    composioSlug: 'pinterest',
  },
  {
    slug: 'reddit',
    displayName: 'Reddit',
    icon: 'message-circle',
    description: 'Communities, posts, and discussions',
    category: 'Social Media',
    composioSlug: 'reddit',
  },
  {
    slug: 'twitch',
    displayName: 'Twitch',
    icon: 'video',
    description: 'Live streams, channels, and communities',
    category: 'Social Media',
    composioSlug: 'twitch',
  },

  // Finance — additional Composio-managed OAuth services
  {
    slug: 'freeagent',
    displayName: 'FreeAgent',
    icon: 'calculator',
    description: 'Small business accounting, invoices, and expenses',
    category: 'Finance',
    composioSlug: 'freeagent',
  },
  {
    slug: 'freshbooks',
    displayName: 'FreshBooks',
    icon: 'calculator',
    description: 'Invoices, expenses, and time tracking',
    category: 'Finance',
    composioSlug: 'freshbooks',
  },
  {
    slug: 'moneybird',
    displayName: 'Moneybird',
    icon: 'calculator',
    description: 'Invoices, expenses, and small business accounting',
    category: 'Finance',
    composioSlug: 'moneybird',
  },
  {
    slug: 'splitwise',
    displayName: 'Splitwise',
    icon: 'receipt',
    description: 'Shared expenses, groups, and balances',
    category: 'Finance',
    composioSlug: 'splitwise',
  },
  {
    slug: 'square',
    displayName: 'Square',
    icon: 'credit-card',
    description: 'Payments, orders, customers, and inventory',
    category: 'Finance',
    composioSlug: 'square',
  },
  {
    slug: 'ynab',
    displayName: 'YNAB',
    icon: 'calculator',
    description: 'Budgets, accounts, and spending',
    category: 'Finance',
    composioSlug: 'ynab',
  },
  {
    slug: 'zoho_books',
    displayName: 'Zoho Books',
    icon: 'calculator',
    description: 'Accounting, invoices, and expenses',
    category: 'Finance',
    composioSlug: 'zoho_books',
  },
  {
    slug: 'zoho_invoice',
    displayName: 'Zoho Invoice',
    icon: 'receipt',
    description: 'Invoices, recurring billing, and expenses',
    category: 'Finance',
    composioSlug: 'zoho_invoice',
  },

  // Analytics & Data — additional Composio-managed OAuth services
  {
    slug: 'google_analytics',
    displayName: 'Google Analytics',
    icon: 'bar-chart',
    description: 'Website and app traffic reports',
    category: 'Analytics & Data',
    composioSlug: 'google_analytics',
    connectNotice: googleConnectNotice(genericGoogleAccess('Google Analytics')),
  },
  {
    slug: 'googlebigquery',
    displayName: 'Google BigQuery',
    icon: 'database',
    description: 'Cloud data warehouse and SQL queries',
    category: 'Analytics & Data',
    composioSlug: 'googlebigquery',
    connectNotice: googleConnectNotice(genericGoogleAccess('Google BigQuery')),
  },
  {
    slug: 'google_search_console',
    displayName: 'Google Search Console',
    icon: 'search',
    description: 'Search performance, sitemaps, and URL inspection',
    category: 'Analytics & Data',
    composioSlug: 'google_search_console',
    connectNotice: googleConnectNotice(genericGoogleAccess('Google Search Console')),
  },
  {
    slug: 'notebook_lm',
    displayName: 'NotebookLM Enterprise',
    icon: 'book-open',
    description: 'Enterprise notebooks and sources in a Google Cloud project',
    category: 'Analytics & Data',
    composioSlug: 'notebook_lm',
    connectNotice: googleConnectNotice(genericGoogleAccess('NotebookLM Enterprise')),
  },

  // Google Workspace — additional Composio-managed OAuth services
  {
    slug: 'google_classroom',
    displayName: 'Google Classroom',
    icon: 'graduation-cap',
    description: 'Classes, coursework, and student submissions',
    category: 'Google Workspace',
    composioSlug: 'google_classroom',
    connectNotice: googleConnectNotice(genericGoogleAccess('Google Classroom')),
  },
  {
    slug: 'googlephotos',
    displayName: 'Google Photos',
    icon: 'image',
    description: 'Photo albums and media management',
    category: 'Google Workspace',
    composioSlug: 'googlephotos',
    connectNotice: googleConnectNotice(genericGoogleAccess('Google Photos')),
  },
  {
    slug: 'googlesuper',
    displayName: 'Google Super',
    icon: 'cloud',
    description: 'Multiple Google services through one connection',
    category: 'Google Workspace',
    composioSlug: 'googlesuper',
    connectNotice: googleConnectNotice(genericGoogleAccess('Google Super')),
  },

  // Maps & Location — additional Composio-managed OAuth services
  {
    slug: 'google_maps',
    displayName: 'Google Maps',
    icon: 'map',
    description: 'Location data, places, and directions',
    category: 'Maps & Location',
    composioSlug: 'google_maps',
    connectNotice: googleConnectNotice(genericGoogleAccess('Google Maps')),
  },

  // Recruiting — additional Composio-managed OAuth services
  {
    slug: 'greenhouse',
    displayName: 'Greenhouse',
    icon: 'users',
    description: 'Recruiting, candidates, and job applications',
    category: 'Recruiting',
    composioSlug: 'greenhouse',
  },

  // E-commerce — additional Composio-managed OAuth services
  {
    slug: 'gumroad',
    displayName: 'Gumroad',
    icon: 'shopping-bag',
    description: 'Product sales, customers, and memberships',
    category: 'E-commerce',
    composioSlug: 'gumroad',
  },
  {
    slug: 'shippo',
    displayName: 'Shippo',
    icon: 'package',
    description: 'Shipping labels, packages, and tracking',
    category: 'E-commerce',
    composioSlug: 'shippo',
  },
  {
    slug: 'zoho_inventory',
    displayName: 'Zoho Inventory',
    icon: 'package',
    description: 'Stock, orders, and inventory management',
    category: 'E-commerce',
    composioSlug: 'zoho_inventory',
  },

  // Design — additional Composio-managed OAuth services
  {
    slug: 'miro',
    displayName: 'Miro',
    icon: 'layout-grid',
    description: 'Collaborative whiteboards and visual planning',
    category: 'Design',
    composioSlug: 'miro',
  },
  {
    slug: 'mural',
    displayName: 'Mural',
    icon: 'layout-grid',
    description: 'Visual collaboration and digital whiteboards',
    category: 'Design',
    composioSlug: 'mural',
  },
  {
    slug: 'zeplin',
    displayName: 'Zeplin',
    icon: 'pen-tool',
    description: 'Design projects, screens, components, and assets',
    category: 'Design',
    composioSlug: 'zeplin',
  },

  // Field Services — additional Composio-managed OAuth services
  {
    slug: 'servicem8',
    displayName: 'ServiceM8',
    icon: 'wrench',
    description: 'Field service jobs, scheduling, quotes, and invoices',
    category: 'Field Services',
    composioSlug: 'servicem8',
  },
]

const SLUG_KEY: Record<ProviderName, keyof Provider> = {
  composio: 'composioSlug',
  nango: 'nangoSlug',
}

export function getProvider(slug: string): Provider | undefined {
  return SUPPORTED_PROVIDERS.find((p) => p.slug === slug)
}

/** The provider's display name, or its slug capitalized when the catalog does not list it. */
export function getProviderDisplayName(slug: string): string {
  return getProvider(slug)?.displayName ?? `${slug.charAt(0).toUpperCase()}${slug.slice(1)}`
}

export function getAllProviders(providerName?: ProviderName): Provider[] {
  if (!providerName) return SUPPORTED_PROVIDERS
  const key = SLUG_KEY[providerName]
  return SUPPORTED_PROVIDERS.filter((p) => p[key] != null)
}

/** The accounts an agent may discover and request: the agent's search and account requests both offer exactly these. */
export function getAgentOfferedProviders(providerName: ProviderName, platformComposio: boolean): Provider[] {
  return getAllProviders(providerName).filter((provider) => !provider.unlisted && (!provider.platformOnly || platformComposio))
}

export function isProviderSupported(slug: string, providerName?: ProviderName): boolean {
  const entry = SUPPORTED_PROVIDERS.find((p) => p.slug === slug)
  if (!entry) return false
  if (!providerName) return true
  return entry[SLUG_KEY[providerName]] != null
}

export function getProviderSlug(slug: string, providerName: ProviderName): string {
  const entry = getProvider(slug)
  if (!entry) return slug
  return (entry[SLUG_KEY[providerName]] as string | undefined) ?? slug
}

export function getToolkitSlugFromProviderSlug(providerSlug: string, providerName: ProviderName): string | undefined {
  const key = SLUG_KEY[providerName]
  const entry = SUPPORTED_PROVIDERS.find((p) => p[key] === providerSlug)
  return entry?.slug
}
