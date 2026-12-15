const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { assertMobileFaceProfile, readYunetPunchEvidence, MOBILEFACE_DIMENSION } = require('../src/services/faceEnrollmentService');

function unitVector() {
  const values = new Array(MOBILEFACE_DIMENSION).fill(0);
  values[0] = 1;
  return values;
}

describe('mobilefacenet profile validation', () => {
  it('accepts 3 normalized templates for the current model', () => {
    const profile = assertMobileFaceProfile({
      model: 'mobilefacenet_sface_v1',
      dimension: MOBILEFACE_DIMENSION,
      embeddings: [unitVector(), unitVector(), unitVector()],
    });
    assert.equal(profile.embeddings.length, 3);
    assert.equal(profile.dimension, 128);
  });

  it('rejects a legacy face-api descriptor', () => {
    assert.throws(
      () => assertMobileFaceProfile({
        model: 'faceapi_128',
        dimension: 128,
        embeddings: [unitVector(), unitVector(), unitVector()],
      }),
      (err) => err.code === 'FACE_MODEL_MISMATCH'
    );
  });

  it('rejects samples of the same person that do not agree', () => {
    const other = unitVector();
    other[0] = 0;
    other[1] = 1;
    assert.throws(
      () => assertMobileFaceProfile({
        model: 'mobilefacenet_sface_v1',
        dimension: 128,
        embeddings: [unitVector(), unitVector(), other],
      }),
      (err) => err.code === 'FACE_SAMPLES_MISMATCH'
    );
  });

  it('rejects a vector that is not unit length', () => {
    const bad = unitVector();
    bad[0] = 4;
    assert.throws(
      () => assertMobileFaceProfile({
        model: 'mobilefacenet_sface_v1',
        dimension: 128,
        embeddings: [bad, unitVector(), unitVector()],
      }),
      (err) => err.code === 'FACE_SAMPLES_INVALID'
    );
  });
});

describe('yunet punch evidence', () => {
  it('rejects a punch that is not an accepted YuNet match', () => {
    const result = readYunetPunchEvidence({ recognition_model: 'mobilefacenet_sface_v1', outcome: 'MATCH' });
    assert.equal(result.ok, false);
  });

  it('rejects a score below the configured floor', () => {
    const result = readYunetPunchEvidence({
      recognition_model: 'yunet_sface_v2',
      outcome: 'MATCH',
      best_score: 0.4,
      client_event_id: 'yunet-event-1',
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'FACE_NOT_RECOGNIZED');
  });

  it('accepts a match above the floor when there is no second employee', () => {
    const result = readYunetPunchEvidence({
      recognition_model: 'yunet_sface_v2',
      outcome: 'MATCH',
      best_score: 0.82,
      client_event_id: 'yunet-event-1',
    });
    assert.equal(result.ok, true);
  });

  it('rejects a margin that does not match the two scores', () => {
    const result = readYunetPunchEvidence({
      recognition_model: 'yunet_sface_v2',
      outcome: 'MATCH',
      best_score: 0.82,
      second_score: 0.2,
      margin: 0.9,
      client_event_id: 'yunet-event-1',
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'FACE_EVIDENCE_INVALID');
  });
});
