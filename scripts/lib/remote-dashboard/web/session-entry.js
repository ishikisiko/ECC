'use strict';

const threadId = location.hash.slice(1);
const previousConversation = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}$/.test(threadId);

location.replace(previousConversation ? '/classic-sessions#' + threadId : '/');
