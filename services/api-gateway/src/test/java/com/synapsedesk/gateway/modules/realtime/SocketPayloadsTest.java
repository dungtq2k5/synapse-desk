package com.synapsedesk.gateway.modules.realtime;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.function.Function;
import java.util.stream.Stream;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.Arguments;
import org.junit.jupiter.params.provider.MethodSource;

/**
 * Each row is the wording the contract suite pins for the same payload
 * (first message only), quirks included.
 */
class SocketPayloadsTest {

  private static final String U = "11111111-1111-4111-8111-111111111111";

  private static Map<String, Object> send(Object... overrides) {
    Map<String, Object> body = new HashMap<>(
      Map.of("ticketId", U, "content", "x", "clientMessageId", U)
    );
    for (int i = 0; i < overrides.length; i += 2) {
      body.put((String) overrides[i], overrides[i + 1]);
    }
    return body;
  }

  private static Map<String, Object> without(String field) {
    Map<String, Object> body = send();
    body.remove(field);
    return body;
  }

  private static Map<String, Object> attachment(Object path, Object name) {
    Map<String, Object> item = new HashMap<>();
    item.put("objectPath", path);
    item.put("fileName", name);
    return item;
  }

  static Stream<Arguments> messageSend() {
    Map<String, Object> extra = attachment("a", "b");
    extra.put("x", 1);
    return Stream.of(
      Arguments.of(
        without("content"),
        "content must be shorter than or equal to 20000 characters"
      ),
      Arguments.of(
        send("content", 5),
        "content must be shorter than or equal to 20000 characters"
      ),
      Arguments.of(
        send("content", ""),
        "content must be longer than or equal to 1 characters"
      ),
      Arguments.of(send("ticketId", 5), "ticketId must be a UUID"),
      Arguments.of(
        send("ticketId", "x", "content", ""),
        "ticketId must be a UUID"
      ),
      Arguments.of(
        send("ticketId", "x", "mood", 1),
        "property mood should not exist"
      ),
      Arguments.of(
        send("isInternalNote", null),
        "isInternalNote can't be null; leave it out instead"
      ),
      Arguments.of(
        send("isInternalNote", "yes"),
        "isInternalNote must be a boolean value"
      ),
      Arguments.of(send("invokeAi", 1), "invokeAi must be a boolean value"),
      Arguments.of(
        send("attachments", null),
        "attachments can't be null; leave it out instead"
      ),
      Arguments.of(
        send("attachments", "a"),
        "attachments must contain no more than 5 elements"
      ),
      Arguments.of(
        send("attachments", Collections.nCopies(6, attachment("a", "b"))),
        "attachments must contain no more than 5 elements"
      ),
      Arguments.of(
        send("attachments", List.of(extra)),
        "attachments is invalid"
      ),
      Arguments.of(
        send("attachments", List.of(attachment("a", "  "))),
        "attachments is invalid"
      ),
      Arguments.of(send("attachments", List.of("a")), "attachments is invalid"),
      Arguments.of(
        "hello",
        "an unknown value was passed to the validate function"
      ),
      Arguments.of(null, "ticketId must be a UUID"),
      Arguments.of(
        List.of(),
        "an unknown value was passed to the validate function"
      )
    );
  }

  @ParameterizedTest
  @MethodSource
  void messageSend(Object body, String refusal) {
    assertThatThrownBy(() -> SocketPayloads.messageSend(body))
      .isInstanceOf(SocketRefusal.class)
      .hasMessage(refusal);
  }

  @Test
  void aValidMessageIsReadWithItsAttachmentsTrimmed() {
    MessageSendBody body = SocketPayloads.messageSend(
      send("content", "   ", "attachments", List.of(attachment(" a ", " b ")))
    );

    assertThat(body.content()).isEqualTo("   ");
    assertThat(body.attachments()).containsExactly(
      new NewAttachmentBody("a", "b")
    );
    assertThat(body.isInternalNote()).isNull();
    assertThat(
      SocketPayloads.messageSend(send("attachments", List.of())).attachments()
    ).isEmpty();
  }

  static Stream<Arguments> presenceState() {
    return Stream.of(
      Arguments.of(
        "online",
        "an unknown value was passed to the validate function"
      ),
      Arguments.of(
        null,
        "state must be one of the following values: online, away, busy, offline"
      ),
      Arguments.of(
        Map.of("state", 5),
        "state must be one of the following values: online, away, busy, offline"
      ),
      Arguments.of(
        Map.of("state", "x", "mood", 1),
        "property mood should not exist"
      )
    );
  }

  @ParameterizedTest
  @MethodSource
  void presenceState(Object body, String refusal) {
    assertThatThrownBy(() -> SocketPayloads.presenceState(body)).hasMessage(
      refusal
    );
  }

  @Test
  void aKnownPresenceStateIsRead() {
    assertThat(SocketPayloads.presenceState(Map.of("state", "busy"))).isEqualTo(
      "busy"
    );
  }

  @Test
  void anIdIsTakenBareOrFromItsObjectAndMustBeAUuid() {
    Function<Object, String> ticket = SocketPayloads::ticketId;
    assertThat(ticket.apply(U)).isEqualTo(U);
    assertThat(ticket.apply(Map.of("ticketId", U))).isEqualTo(U);
    assertThatThrownBy(() -> ticket.apply("t1")).hasMessage(
      "A valid ticketId is required"
    );
    assertThatThrownBy(() ->
      SocketPayloads.streamId(Map.of("streamId", 5))
    ).hasMessage("A valid streamId is required");
  }
}
