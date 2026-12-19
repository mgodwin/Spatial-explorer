// Focalboard (React + Redux Toolkit web app for Trello/Notion-style boards): where things sit on screen.
// Areas group UI folders into the parts of the screen a person would name; written by Claude after looking at the app.
const AREAS = [
  ['board', /\/(kanban|table|gallery|calendar|centerPanel|workspace|calculations|viewMenu|viewHeader)[/.]/],
  ['card', /\/(cardDetail|cardDialog|cardActionsMenu|content|contentBlock|blocksEditor|addContentMenuItem|blockIconSelector|markdownEditorInput|markdownEditor)[/.]|^src\/properties\//],
  ['sidebar', /\/(sidebar|createCategory|boardsSwitcherDialog|boardsSwitcher|searchDialog)[/.]/],
  ['share', /\/shareBoard[/.]/],
  ['templates', /\/boardTemplateSelector[/.]/],
  ['settings', /\/(globalHeader|cardLimitNotification)[/.]/],
  ['onboarding', /\/(onboardingTour|tutorial_tour_tip|welcome)[/.]/],
  ['account', /\/(loginPage|registerPage|changePasswordPage)[/.]/],
  ['loading', /\/(boardPage|withWebSockets|modal)[/.]|^src\/(app|router|url)[/.]/],
];
export function area(file) { for (const [a, re] of AREAS) if (re.test(file || '')) return a; return null; }
export const meta = {
  title: 'Focalboard, by behavior',
  repoUrl: 'https://github.com/mattermost-community/focalboard',
  sub: 'webapp/',
  serverName: 'Focalboard server (REST API)',
  serverWhat: 'The Go server in the same repository. Every lasting change is a call here; the browser only keeps a copy in its stores.',
};
