import { describe, expect, it } from 'vitest'
import {
  cleanCustomFields, customAnswerKey, joinChoices, splitChoices, validateCustomAnswers,
  type WaiverCustomField,
} from '@/lib/waiver-custom-fields'
import { describeAnswers } from '@/lib/waivers'

const f = (o: Partial<WaiverCustomField>): WaiverCustomField => ({
  id: 'q1', label: 'Question', type: 'text', required: false, placement: 'details', profileKey: null, ...o,
})
const a = (id: string, v: string) => ({ [customAnswerKey(id)]: v })

describe('validateCustomAnswers', () => {
  it('requires required answers and ignores optional blanks', () => {
    expect(validateCustomAnswers([f({ required: true, label: 'Diet' })], {})).toMatch('Diet')
    expect(validateCustomAnswers([f({ required: true })], a('q1', '   '))).not.toBeNull()
    expect(validateCustomAnswers([f({})], {})).toBeNull()
    expect(validateCustomAnswers(undefined, {})).toBeNull()
  })

  it('checks answers against their type', () => {
    expect(validateCustomAnswers([f({ type: 'email' })], a('q1', 'nope'))).not.toBeNull()
    expect(validateCustomAnswers([f({ type: 'email' })], a('q1', 'x@y.co'))).toBeNull()
    expect(validateCustomAnswers([f({ type: 'number' })], a('q1', 'ten'))).not.toBeNull()
    expect(validateCustomAnswers([f({ type: 'yes_no' })], a('q1', 'Maybe'))).not.toBeNull()
    expect(validateCustomAnswers([f({ type: 'select', options: ['A'] })], a('q1', 'B'))).not.toBeNull()
    expect(validateCustomAnswers([f({ type: 'select', options: ['A'] })], a('q1', 'A'))).toBeNull()
  })

  it('accepts several chosen options, including ones with commas', () => {
    const field = f({ type: 'multi_select', options: ['Vegan', 'Nuts, peanuts'] })
    expect(validateCustomAnswers([field], a('q1', joinChoices(['Vegan', 'Nuts, peanuts'])))).toBeNull()
    expect(validateCustomAnswers([field], a('q1', joinChoices(['Vegan', 'Other'])))).not.toBeNull()
    expect(splitChoices(joinChoices(['Vegan', 'Nuts, peanuts']))).toEqual(['Vegan', 'Nuts, peanuts'])
  })
})

describe('cleanCustomFields', () => {
  it('trims, drops empty choices and unknown profile keys', () => {
    const { fields, error } = cleanCustomFields([
      f({ label: '  Diet ', type: 'select', options: ['A', ' ', 'A', 'B'], profileKey: 'nope' as never, help: ' ' }),
    ])
    expect(error).toBeNull()
    expect(fields[0]).toEqual({ id: 'q1', label: 'Diet', type: 'select', required: false,
      placement: 'details', options: ['A', 'B'], profileKey: null })
  })

  it('refuses unlabeled questions, empty choice lists and a profile detail used twice', () => {
    expect(cleanCustomFields([f({ label: ' ' })]).error).not.toBeNull()
    expect(cleanCustomFields([f({ type: 'multi_select', options: [] })]).error).not.toBeNull()
    expect(cleanCustomFields([
      f({ id: 'a', profileKey: 'dietary_requirements' }),
      f({ id: 'b', profileKey: 'dietary_requirements' }),
    ]).error).toMatch('Dietary requirements')
  })
})

describe('describeAnswers', () => {
  it('labels built-in and custom answers from the snapshot, in form order', () => {
    const rows = describeAnswers(
      { phone: true, custom: [f({ id: 'd', label: 'Diet', type: 'multi_select', profileKey: 'dietary_requirements' })] },
      { [customAnswerKey('d')]: 'Vegan\nHalaal', phone: '082', legacy: 'x' },
    )
    expect(rows.map(r => [r.label, r.value, r.profileLabel])).toEqual([
      ['Phone number', '082', null],
      ['Diet', 'Vegan, Halaal', 'Dietary requirements'],
      ['legacy', 'x', null],
    ])
  })
})
