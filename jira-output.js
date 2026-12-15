/* exported jiraTicketPath, keyOfJiraHref, rewriteTicketLinks */

const JIRA_FOLDER = '_jira';
const JIRA_REFERENCED_FOLDER = '_referenced';
const JIRA_FILE_SUFFIX = ' shortened.xml';
const JIRA_OUTPUT_BROWSE_PATH_RE = /^(?:\/[^/]+)*?\/browse\/([A-Z][A-Z0-9]+-\d+)\/?$/;
const JIRA_OUTPUT_URL_RE = /https?:\/\/[^\s"'<>]+/gi;

function jiraTicketPath(zipFolder, ticket) {
  const folder = ticket.referenced ? `${JIRA_FOLDER}/${JIRA_REFERENCED_FOLDER}` : JIRA_FOLDER;
  return `${zipFolder}/${folder}/${ticket.key}${JIRA_FILE_SUFFIX}`;
}

function keyOfJiraHref(href) {
  let url;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  const match = url.pathname.match(JIRA_OUTPUT_BROWSE_PATH_RE);
  return match ? `${url.host}/${match[1]}` : null;
}

function rewriteTicketLinks(xml, pathByKey, fromPath) {
  return xml.replace(JIRA_OUTPUT_URL_RE, url => {
    const target = pathByKey[keyOfJiraHref(url)];
    return target ? computeRelativePath(fromPath, target) : url;
  });
}
