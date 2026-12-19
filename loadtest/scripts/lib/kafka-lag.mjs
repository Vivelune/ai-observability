// Consumer lag = how far the worker's committed position is behind the end of the topic.

/**
 * topicOffsets: [{ partition, high, low }]   (from admin.fetchTopicOffsets)
 * groupOffsets: [{ partition, offset }]      (from admin.fetchOffsets; "-1" means nothing committed yet)
 */
export function computeLag(topicOffsets, groupOffsets) {
  const committedByPartition = new Map(
    groupOffsets.map((g) => [Number(g.partition), Number(g.offset)]),
  );
  let published = 0;
  let committed = 0;
  let lag = 0;
  for (const t of topicOffsets) {
    const high = Number(t.high ?? t.offset);
    const low = Number(t.low ?? 0);
    const group = committedByPartition.get(Number(t.partition));
    const position = group === undefined || group < 0 ? low : group;
    published += high;
    committed += position;
    lag += Math.max(0, high - position);
  }
  return { published, committed, lag };
}

export async function sampleKafka(admin, topic, groupId) {
  const topicOffsets = await admin.fetchTopicOffsets(topic);
  const [group] = await admin.fetchOffsets({ groupId, topics: [topic] });
  const groupOffsets = (group?.partitions ?? []).map((p) => ({
    partition: p.partition,
    offset: p.offset,
  }));
  return computeLag(topicOffsets, groupOffsets);
}

export async function endOffset(admin, topic) {
  try {
    const offsets = await admin.fetchTopicOffsets(topic);
    return offsets.reduce((sum, o) => sum + Number(o.high), 0);
  } catch {
    return 0; // topic does not exist (for example the dead-letter topic before the first dead letter)
  }
}
