import { describe, expect, it } from 'vitest'
import { asksFor3dModel, FROM_NOTES } from '../src'

describe('asksFor3dModel', () => {
  it.each([
    'Do your best to build a 3D model of competitive robot based on the game manual. Include all the components the robot would need to compete in the game',
    'make a 3D model of a phone stand',
    'Please create a 3D printable hook',
    'Can you design a 3D model of a robot for this game?',
    'based on the manual, create a 3D model of a robot for the cookie chaos game which can compete',
    'I want you to build a robot in 3D',
    'Try again and make a 3D model of it',
    'Read the rules. Then design a 3d part that holds the battery',
    '3D print me a cable clip',
    'I need a 3D model of a bracket',
    'give me an STL of a gear',
    'Go ahead and generate an STL file for the mount',
    'We should build a 3D version of the intake',
    'model a 3D object shaped like a cookie',
  ])('yes: %s', (q) => expect(asksFor3dModel(q)).toBe(true))

  it.each([
    'How do I make a 3D model?',
    'what is the best way to design a 3D printable hook',
    'Can I make 3D models in this app?',
    'Make a checklist of the 3D printable parts',
    'create a list of parts for the 3D model',
    "Don't make a 3D model, just list the parts",
    'Summarize the game manual',
    'build a checklist for the robot',
    'What does the 3D model need to include?',
    'Is it possible to build a 3D model of the field?',
    'make this a checklist',
  ])('no: %s', (q) => expect(asksFor3dModel(q)).toBe(false))
})

describe('FROM_NOTES', () => {
  it('sees a request made from the notes', () => {
    expect(FROM_NOTES.test('build a 3D model of competitive robot based on the game manual')).toBe(true)
    expect(FROM_NOTES.test('make a 3D model of a phone stand')).toBe(false)
  })
})
