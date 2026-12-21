export const writes = {
  remember: {
    notes: [{ held: 'ask', text: 'HeldCanary' }],
    stored: [
      { index: 0, id: 'n1', title: 'Sprint goals', text: 'StoredCanary', may_supersede: ['HintCanary'] },
      { index: 1, id: 'n1', title: 'Sprint goals', existing: true },
      { index: 2, id: 'n2', title: 'Standup time', existing: true, merged: true },
      { index: 3, id: 'n3', title: 'Launch moved up', superseded: 1 },
      { index: 4, id: 'n4', title: 'Deploy [secret]', placeholders: ['codex-password-baba'], value: 'SecretCanary' },
    ],
    refused: [
      { index: 5, code: 'secret', title: 'RefusedTitleCanary', notice: 'RefusalCanary' },
      { index: 6, code: 'read_only', text: 'ReadOnlyCanary' },
      { index: 7, code: 'forgotten', field: 'ForgottenCanary' },
    ],
    superseded: ['OldCanary'], forgot: [], not_found: [],
  },
  remember_conversation: {
    status: 'remembered', facts: 2, screened: { values: 1, private_sentences: 3 },
    messages: [{ role: 'user', content: 'PrivateCanary' }], title: 'TitleCanary', value: 'SecretCanary',
  },
  forget: { forgot: ['RemovedCanary'], withdrawn: ['SourceCanary'], not_found: [], guidance: 'GuidanceCanary' },
}
