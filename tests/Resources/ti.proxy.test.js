/*
 * Titanium SDK
 * Copyright TiDev, Inc. 04/07/2022-Present. All Rights Reserved.
 * Licensed under the terms of the Apache Public License
 * Please see the LICENSE included with this distribution for details.
 */
/* eslint-env titanium, mocha */
/* eslint no-unused-expressions: "off" */
'use strict';
const should = require('./utilities/assertions');

describe('Titanium.Proxy', () => {
	describe('#hasOwnProperty()', () => {
		it('should report false for non-existent ownProperty', () => {
			const label = Ti.UI.createLabel({
				text: 'Hello World!'
			});
			should(label).not.have.ownProperty('madeup');
		});

		it('should report true for ownProperty set in create* function', () => {
			const label = Ti.UI.createLabel({
				text: 'Hello World!'
			});
			should(label).have.ownProperty('text');
		});

		it('should report true for custom property set after construction', () => {
			const label = Ti.UI.createLabel({
				text: 'Hello World!'
			});
			should(label).not.have.ownProperty('madeup');
			label.madeup = 123;
			should(label).have.ownProperty('madeup');
		});
	});

	describe('#getOwnPropertyDescriptor()', () => {
		it('should return undefined for non-existent property', () => {
			const label = Ti.UI.createLabel({
				text: 'Hello World!'
			});
			const desc = Object.getOwnPropertyDescriptor(label, 'madeup');
			should(desc).not.be.ok(); // FIXME: We get null on iOS, according to spec we should get undefined!
		});

		it('should report descriptor for ownProperty set in create* function', () => {
			const label = Ti.UI.createLabel({
				text: 'Hello World!'
			});
			const desc = Object.getOwnPropertyDescriptor(label, 'text');
			// iOS gives: {"value":"Hello World!","writable":false,"enumerable":false,"configurable":true}
			desc.value.should.eql('Hello World!');
		});

		it('should report descriptor for custom property set after construction', () => {
			const label = Ti.UI.createLabel({
				text: 'Hello World!'
			});
			label.madeup = 123;
			const desc = Object.getOwnPropertyDescriptor(label, 'madeup');
			desc.value.should.eql(123);
			// iOS gives: {"value":123,"writable":false,"enumerable":false,"configurable":true}
			// What do we expect in terms of those properties?
		});
	});

	describe('garbage collection', () => {
		// Creates objects, drops them, and waits until most of them are collected. A few may stay, as a
		// stale value on the stack can hold one. The allocations are held for a while, because only a
		// growing heap makes JavaScriptCore collect older objects as well.
		function shouldBeCollected(create, finish) {
			const refs = Array.from({ length: 50 }, () => new WeakRef(create()));
			const start = Date.now();
			let held = [];
			const timer = setInterval(() => {
				const alive = refs.filter(ref => ref.deref() !== undefined).length;
				if (alive < 10) {
					clearInterval(timer);
					finish();
				} else if (Date.now() - start > 15000) {
					clearInterval(timer);
					finish(new Error(`${alive} of ${refs.length} objects were never collected`));
				} else {
					held = held.length < 40 ? held.concat([ new Array(1000000).fill(1.5) ]) : [];
				}
			}, 5);
		}

		it.ios('releases a proxy created by a create* function', function (finish) {
			this.timeout(20000);
			shouldBeCollected(() => Ti.UI.createView(), finish);
		});

		it.ios('releases a proxy first handed to JavaScript as a return value', function (finish) {
			this.timeout(20000);
			shouldBeCollected(() => Ti.Filesystem.getFile(Ti.Filesystem.applicationDataDirectory, 'a.txt'), finish);
		});
	});
});
