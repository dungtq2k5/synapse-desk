package com.synapsedesk.gateway.modules.realtime;

/**
 * The gateway refusing what a socket frame carries (a missing user, a spent
 * budget, a payload that fails validation, a ticket it may not touch): a 400,
 * in its own words.
 */
public final class SocketRefusal extends RuntimeException {

  public SocketRefusal(String message) {
    super(message);
  }
}
