package com.synapsedesk.gateway.modules.realtime;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * The socket payloads, validated by the HTTP body rules, with the wording the
 * contract suite pins (`socket-refusals.contract-spec.ts`), first refusal
 * only. Each method takes the payload as netty-socketio decoded it: a map, a
 * string, a list, a number, or null.
 *
 * <p>The pinned order and wording, quirks included:
 * <ul>
 *   <li>not an object at all (a bare string, a list) is "an unknown value was
 *       passed to the validate function"; no payload is an empty object;
 *   <li>a field nobody declared is refused before the declared ones are read;
 *   <li>within one field, the last-declared rule is reported first: missing
 *       content reads as too long, an attachments string as too many;
 *   <li>a bad attachment is named only as {@code attachments};
 *   <li>a primitive is never converted ({@code 'yes'} isn't a boolean), and
 *       an explicit null is refused for being null.
 * </ul>
 */
final class SocketPayloads {

  /** `@synapsedesk/contracts`' limits, as the REST DTOs state them. */
  static final int MAX_MESSAGE_CONTENT_LENGTH = 20_000;
  static final int MAX_ATTACHMENTS_PER_MESSAGE = 5;
  static final int MAX_OBJECT_PATH_LENGTH = 1024;
  static final int MAX_ATTACHMENT_FILE_NAME_LENGTH = 255;
  static final List<String> PRESENCE_STATES = List.of(
    "online",
    "away",
    "busy",
    "offline"
  );

  /** A UUID of any version, case-insensitive. */
  private static final Pattern UUID = Pattern.compile(
    "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
    Pattern.CASE_INSENSITIVE
  );

  private static final String UNKNOWN_VALUE =
    "an unknown value was passed to the validate function";

  private static final Set<String> MESSAGE_FIELDS = Set.of(
    "ticketId",
    "content",
    "clientMessageId",
    "isInternalNote",
    "invokeAi",
    "attachments"
  );

  private SocketPayloads() {}

  /** `presence:update`: the state, one of {@link #PRESENCE_STATES}. */
  static String presenceState(Object raw) {
    Map<?, ?> body = object(raw, Set.of("state"));
    Object state = body.get("state");
    if (!(state instanceof String text) || !PRESENCE_STATES.contains(text)) {
      throw new SocketRefusal(
        "state must be one of the following values: " +
          String.join(", ", PRESENCE_STATES)
      );
    }

    return text;
  }

  /** `message:send`, validated field by field in the pinned order. */
  static MessageSendBody messageSend(Object raw) {
    Map<?, ?> body = object(raw, MESSAGE_FIELDS);

    String ticketId = uuid(body.get("ticketId"), "ticketId");
    Object content = body.get("content");
    if (
      !(content instanceof String text) ||
      text.length() > MAX_MESSAGE_CONTENT_LENGTH
    ) {
      throw new SocketRefusal(
        "content must be shorter than or equal to " +
          MAX_MESSAGE_CONTENT_LENGTH +
          " characters"
      );
    }
    if (text.isEmpty()) {
      throw new SocketRefusal(
        "content must be longer than or equal to 1 characters"
      );
    }
    String clientMessageId = uuid(
      body.get("clientMessageId"),
      "clientMessageId"
    );
    Boolean isInternalNote = optionalBoolean(body, "isInternalNote");
    Boolean invokeAi = optionalBoolean(body, "invokeAi");

    return new MessageSendBody(
      ticketId,
      text,
      clientMessageId,
      isInternalNote,
      invokeAi,
      attachments(body)
    );
  }

  /** A ticket id given as itself or as `{ ticketId }`. */
  static String ticketId(Object raw) {
    return idOf(raw, "ticketId");
  }

  /** A stream id given as itself or as `{ streamId }`. */
  static String streamId(Object raw) {
    return idOf(raw, "streamId");
  }

  private static String idOf(Object raw, String field) {
    Object id = raw instanceof Map<?, ?> body ? body.get(field) : raw;
    if (!(id instanceof String text) || !UUID.matcher(text).matches()) {
      throw new SocketRefusal("A valid " + field + " is required");
    }

    return text;
  }

  /** An object, with no field it doesn't declare; null reads as empty. */
  private static Map<?, ?> object(Object raw, Set<String> declared) {
    if (raw == null) return Map.of();
    if (!(raw instanceof Map<?, ?> body)) {
      throw new SocketRefusal(UNKNOWN_VALUE);
    }
    for (Object key : body.keySet()) {
      if (!declared.contains(String.valueOf(key))) {
        throw new SocketRefusal("property " + key + " should not exist");
      }
    }

    return body;
  }

  private static String uuid(Object value, String field) {
    if (!(value instanceof String text) || !UUID.matcher(text).matches()) {
      throw new SocketRefusal(field + " must be a UUID");
    }

    return text;
  }

  /** An optional boolean: absent is fine, null and non-booleans aren't. */
  private static Boolean optionalBoolean(Map<?, ?> body, String field) {
    if (!body.containsKey(field)) return null;
    Object value = body.get(field);
    if (value == null) {
      throw new SocketRefusal(field + " can't be null; leave it out instead");
    }
    if (!(value instanceof Boolean flag)) {
      throw new SocketRefusal(field + " must be a boolean value");
    }

    return flag;
  }

  /** `attachments`: up to five `{ objectPath, fileName }`, each trimmed. */
  private static List<NewAttachmentBody> attachments(Map<?, ?> body) {
    if (!body.containsKey("attachments")) return List.of();
    Object value = body.get("attachments");
    if (value == null) {
      throw new SocketRefusal(
        "attachments can't be null; leave it out instead"
      );
    }
    if (
      !(value instanceof List<?> items) ||
      items.size() > MAX_ATTACHMENTS_PER_MESSAGE
    ) {
      throw new SocketRefusal(
        "attachments must contain no more than " +
          MAX_ATTACHMENTS_PER_MESSAGE +
          " elements"
      );
    }

    List<NewAttachmentBody> attachments = new ArrayList<>();
    for (Object item : items) {
      if (!(item instanceof Map<?, ?> attachment)) throw invalidAttachments();
      for (Object key : attachment.keySet()) {
        if (!"objectPath".equals(key) && !"fileName".equals(key)) {
          throw invalidAttachments();
        }
      }
      attachments.add(
        new NewAttachmentBody(
          trimmed(attachment.get("objectPath"), MAX_OBJECT_PATH_LENGTH),
          trimmed(attachment.get("fileName"), MAX_ATTACHMENT_FILE_NAME_LENGTH)
        )
      );
    }

    return attachments;
  }

  private static String trimmed(Object value, int max) {
    if (!(value instanceof String text)) throw invalidAttachments();
    String trimmed = text.strip();
    if (trimmed.isEmpty() || trimmed.length() > max) throw invalidAttachments();

    return trimmed;
  }

  /** A nested failure is named by the outer field only. */
  private static SocketRefusal invalidAttachments() {
    return new SocketRefusal("attachments is invalid");
  }
}
