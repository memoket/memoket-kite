export function fixtureUuid(sequence: number): string {
  const tail = (0x5628abcd9010 + sequence).toString(16)
  return ['12ac78de', 'fab4', '4712', '8dc9', tail].join('-')
}
