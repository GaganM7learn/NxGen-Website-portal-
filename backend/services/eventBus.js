const { EventEmitter } = require('events');

const eventBus = new EventEmitter();
eventBus.setMaxListeners(500);

module.exports = eventBus;
