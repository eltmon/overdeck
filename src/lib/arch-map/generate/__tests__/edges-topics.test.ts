/**
 * PAN-6712 WI-6: topic uses (rules P1-P6, C1-C3) and topic edges.
 */
import { describe, expect, it } from 'vitest';

import { findTopicUses, topicEdges } from '../edges-topics.js';

const producer = (topic: string) => ({ topic, role: 'producer' as const });
const consumer = (topic: string) => ({ topic, role: 'consumer' as const });

describe('findTopicUses: the Mind Your Now strings', () => {
  it('P2 reads convertAndSendToUser with the /user prefix', () => {
    expect(
      findTopicUses('messagingTemplate.convertAndSendToUser(userId, "/queue/notifications", message);', 'jvm'),
    ).toEqual([producer('/user/queue/notifications')]);
  });

  it('C3 reads subscribe({ topic: ... }) across lines', () => {
    const text = "subscribe({\n  topic: '/user/queue/notifications',\n  onMessage: handleMessage,";
    expect(findTopicUses(text, 'js')).toEqual([consumer('/user/queue/notifications')]);
  });
});

describe('findTopicUses: one case per rule', () => {
  it.each([
    ['P1', 'template.convertAndSend("/topic/x", m);', producer('/topic/x')],
    ['P3', '@SendTo("/topic/y")', producer('/topic/y')],
    ['P3 with value =', '@SendTo(value = "/topic/y")', producer('/topic/y')],
    ['P4', '@SendToUser("/queue/z")', producer('/user/queue/z')],
    ['P5', 'kafkaTemplate.send("orders", e);', producer('orders')],
    ['C2', '@JmsListener(destination = "jobs")', consumer('jobs')],
  ])('%s (jvm)', (_rule, text, use) => {
    expect(findTopicUses(text, 'jvm')).toEqual([use]);
  });

  it('C1 reads a single topic and a list of topics', () => {
    expect(findTopicUses('@KafkaListener(topics = "orders")', 'jvm')).toEqual([consumer('orders')]);
    expect(findTopicUses('@KafkaListener(topics = {"a", "b"}, groupId = "g")', 'jvm')).toEqual([
      consumer('a'),
      consumer('b'),
    ]);
    expect(findTopicUses('@KafkaListener(id = "x", topics = ["k1"])', 'jvm')).toEqual([consumer('k1')]);
  });

  it.each([
    ['P6', "await producer.send({ topic: 'orders', messages });", producer('orders')],
    ['C3 positional', "client.subscribe('/topic/z', cb);", consumer('/topic/z')],
    ['C3 backtick literal', 'client.subscribe(`/topic/plain`, cb);', consumer('/topic/plain')],
    ['C3 topics list', "consumer.subscribe({ topics: ['t1'], fromBeginning: true })", consumer('t1')],
  ])('%s (js)', (_rule, text, use) => {
    expect(findTopicUses(text, 'js')).toEqual([use]);
  });

  it('returns uses in text order with duplicates kept', () => {
    const text = ['@KafkaListener(topics = "b")', 'kafka.send("a", x);', 'kafka.send("a", y);'].join('\n');
    expect(findTopicUses(text, 'jvm')).toEqual([consumer('b'), producer('a'), producer('a')]);
  });
});

describe('findTopicUses: negatives', () => {
  it('ignores a destination held in a variable', () => {
    expect(findTopicUses('template.convertAndSend(destination, message);', 'jvm')).toEqual([]);
  });

  it('ignores a template literal with an interpolation', () => {
    expect(findTopicUses('client.subscribe(`/topic/household/${id}`);', 'js')).toEqual([]);
  });

  it('ignores send on a receiver whose name does not contain kafka', () => {
    expect(findTopicUses('emailClient.send("hello");', 'jvm')).toEqual([]);
  });

  it('ignores JVM rules in JS files and JS rules in JVM files', () => {
    expect(findTopicUses('kafkaTemplate.send("orders", e);', 'js')).toEqual([]);
    expect(findTopicUses("client.subscribe('/topic/z', cb);", 'jvm')).toEqual([]);
  });

  it('ignores unsubscribe and a concatenated first argument', () => {
    expect(findTopicUses("client.unsubscribe('/topic/z');", 'js')).toEqual([]);
    expect(findTopicUses('template.convertAndSend("/topic/" + id, m);', 'jvm')).toEqual([]);
  });
});

describe('topicEdges', () => {
  it('links a producer box to a consumer box of the same topic', () => {
    expect(
      topicEdges([
        { ...producer('/user/queue/notifications'), boxId: 'api' },
        { ...consumer('/user/queue/notifications'), boxId: 'fe' },
      ]),
    ).toEqual([{ from: 'api', to: 'fe', label: 'topic /user/queue/notifications' }]);
  });

  it('gives no edge when producer and consumer share a box', () => {
    expect(topicEdges([{ ...producer('t'), boxId: 'a' }, { ...consumer('t'), boxId: 'a' }])).toEqual([]);
  });

  it('gives no edge for a topic without a consumer', () => {
    expect(topicEdges([{ ...producer('t'), boxId: 'a' }, { ...consumer('u'), boxId: 'b' }])).toEqual([]);
  });

  it('merges two topics between one pair into one sorted label', () => {
    expect(
      topicEdges([
        { ...producer('b'), boxId: 'p' },
        { ...producer('a'), boxId: 'p' },
        { ...consumer('a'), boxId: 'c' },
        { ...consumer('b'), boxId: 'c' },
      ]),
    ).toEqual([{ from: 'p', to: 'c', label: 'topics a, b' }]);
  });

  it('counts topics when the merged label would pass 120 characters', () => {
    const uses = Array.from({ length: 30 }, (_, i) => `/topic/a-rather-long-topic-name-${i}`).flatMap((topic) => [
      { ...producer(topic), boxId: 'p' },
      { ...consumer(topic), boxId: 'c' },
    ]);
    expect(topicEdges(uses)).toEqual([{ from: 'p', to: 'c', label: '30 topics' }]);
  });
});
