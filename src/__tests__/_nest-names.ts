/** A template prints Nest's names with `nestName`, so an entity may have one of them. Here they are what they print, for a test that reads the template itself. */
export const withNestNames = (template: string): string => template.replace(/(?:<%=\s*|\$\{)nestName\('(\w+)'\)\s*(?:%>|\})/g, '$1');
