import type { Case } from './memory-relevance';

// Additional synthetic queries written after the initial gate comparison.
// General teaching questions deliberately have no personal memory targets.
export const gateChallenge: Case[] = [
  { name: 'general key phrase', query: 'What is the database engine?', workspace: 'atlas', relevant: [] },
  { name: 'general format phrase', query: 'What is the answer format?', workspace: null, relevant: [] },
  { name: 'general tone phrase', query: 'What is the writing tone?', workspace: null, relevant: [] },
  { name: 'personal general lesson', query: 'How do I use a database engine in a tutorial?', workspace: 'atlas', relevant: [] },
  { name: 'my homework', query: 'Explain the language of my history textbook', workspace: null, relevant: [] },
  { name: 'style instruction', query: 'Please keep responses brief', workspace: null, relevant: ['format'] },
  { name: 'saved tone', query: 'Which writing tone did I request?', workspace: null, relevant: ['tone'] },
  { name: 'my editor', query: 'Remind me of my editor', workspace: null, relevant: ['editor'] },
  { name: 'project database', query: 'Which database is this project using?', workspace: 'atlas', relevant: ['db-atlas'] },
  { name: 'indirect deployment', query: 'Where is the deployment region?', workspace: 'orbit', relevant: ['deploy'] },
  { name: 'framework without cue', query: 'Name the test framework', workspace: 'atlas', relevant: ['tests'] },
  { name: 'specific technology lesson', query: 'Explain JavaScript closures', workspace: 'atlas', relevant: [] },
  { name: 'style instruction with topic', query: 'Please keep answers brief for my history homework', workspace: null, relevant: ['format'] },
  { name: 'different workspace', query: 'What database does this workspace use?', workspace: 'orbit', relevant: ['db-orbit'] },
  { name: 'unrelated style question', query: 'What is a formal writing tone?', workspace: null, relevant: [] },
  { name: 'units without cue', query: 'Should measurements use metric units?', workspace: null, relevant: ['units'] },
];
