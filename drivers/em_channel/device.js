
'use strict';

const Homey = require('homey');

const ENERGY_RESET_EPSILON_KWH = 0.05;

class EmChannelDevice extends Homey.Device {

  async onInit() {
    this.log(`EmChannelDevice initialized: ${this.getName()}`);

    this._channelId = this.getData().channelId;
    this._deviceMac = this.getData().deviceMac || this.getData().mac;
    this._channelKey = `${String(this._deviceMac || '').toUpperCase()}:${this._channelId}`;

    // Restore cumulative energy counters after a Homey/app restart.
    const storedMeters = await this.getStoreValue('cumulative_meters');
    this._cumulativeMeters =
      storedMeters && typeof storedMeters === 'object' && !Array.isArray(storedMeters)
        ? storedMeters
        : {};

    // Discard malformed persisted meter states.
    for (const [key, state] of Object.entries(this._cumulativeMeters)) {
      if (
        !state ||
        !Number.isFinite(Number(state.cumulative)) ||
        Number(state.cumulative) < 0
      ) {
        delete this._cumulativeMeters[key];
      }
    }

    this._energyRole = this.getSetting('power_role') || 'consumption';

    const configuredCounter = this.getSetting('production_counter');
    this._productionCounter = ['monthEnergy', 'monthRetEnergy'].includes(configuredCounter)
      ? configuredCounter
      : 'monthRetEnergy';

    this._invertPower = this.getSetting('invert_power') === true;
    this._loggedFirstChannelUpdate = false;
    this._lastCostUnit = null;

    // Serialize updates so monthly counter readings cannot race each other.
    this._channelUpdateQueue = Promise.resolve();

    const capabilities = typeof this.getCapabilities === 'function'
      ? this.getCapabilities()
      : [];

    this.log(
      `EmChannelDevice snapshot ${this._channelKey}: ` +
      `available=${this.getAvailable()} caps=${JSON.stringify(capabilities)}`
    );

    await this._applyEnergyRole();

    this.homey.app.registerChannelHandler(
      this._deviceMac,
      this._channelId,
      (data) => {
        this._channelUpdateQueue = this._channelUpdateQueue
          .then(() => this._onChannelData(data))
          .catch(err => {
            this.error('Channel data error:', err.message || err);
          });
      }
    );

    this.log(`EmChannelDevice ch${this._channelId} ready — waiting for parent dispatch`);
  }

  async _onChannelData(data) {
    if (!data || typeof data !== 'object') return;

    if (data.power === 0) {
      if (data.apparentPower == null) data.apparentPower = 0;
      if (data.current == null) data.current = 0;
      if (data.pf == null) data.pf = 0;
    }

    const updates = [];

    if (data.power != null) {
      const rawPower = Number(data.power);
      if (Number.isFinite(rawPower)) {
        const power = this._invertPower ? -rawPower : rawPower;
        updates.push(this._updateCapability('measure_power', power));
      }
    }

    if (data.voltage != null) {
      updates.push(this._updateCapability('measure_voltage', data.voltage));
    }
    if (data.current != null) {
      updates.push(this._updateCapability('measure_current', data.current));
    }
    if (data.apparentPower != null) {
      updates.push(this._updateCapability('measure_apparent_power', data.apparentPower));
    }
    if (data.pf != null) {
      updates.push(this._updateCapability('measure_power_factor', data.pf));
    }

    if (this._energyRole === 'production') {
      const rawProductionEnergy = data[this._productionCounter];

      if (rawProductionEnergy != null) {
        const cumulative = await this._monthlyToCumulative(
          rawProductionEnergy,
          'production',
          'meter_power.exported'
        );

        if (cumulative != null) {
          updates.push(this._updateCapability('meter_power.exported', cumulative));
        }
      }
    } else {
      if (data.monthEnergy != null) {
        const cumulative = await this._monthlyToCumulative(
          data.monthEnergy,
          'imported',
          'meter_power'
        );

        if (cumulative != null) {
          updates.push(this._updateCapability('meter_power', cumulative));
        }
      }

      if (data.monthRetEnergy != null) {
        const cumulative = await this._monthlyToCumulative(
          data.monthRetEnergy,
          'exported',
          'meter_power.exported'
        );

        if (cumulative != null) {
          updates.push(this._updateCapability('meter_power.exported', cumulative));
        }
      }
    }

    if (data.weekEnergy != null) {
      updates.push(this._updateCapability('meter_power_week', data.weekEnergy));
    }
    if (data.dayEnergy != null) {
      updates.push(this._updateCapability('meter_power_day', data.dayEnergy));
    }

    if (data.dayEnergy != null && this._energyRole === 'consumption') {
      const price = this.homey.app.getElectricityPrice(this._deviceMac);

      if (price > 0) {
        const symbol = this.homey.app.getCurrencySymbol(this._deviceMac);

        if (symbol !== this._lastCostUnit) {
          this.log(
            `EmChannelDevice ${this._channelKey} ` +
            `setCapabilityOptions meter_cost_day units=${symbol}`
          );
          this._lastCostUnit = symbol;
        }

        await this.setCapabilityOptions('meter_cost_day', { units: symbol }).catch(() => {});
        updates.push(this._updateCapability('meter_cost_day', data.dayEnergy * price));
      }
    }

    await Promise.all(updates).catch(err => {
      this.error('Capability update error:', err.message || err);
    });

    if (!this._loggedFirstChannelUpdate) {
      this._loggedFirstChannelUpdate = true;
      this.log(
        `EmChannelDevice first data ${this._channelKey}: ` +
        `power=${data.power} voltage=${data.voltage} current=${data.current} ` +
        `day=${data.dayEnergy} month=${data.monthEnergy}`
      );
    }

    if (!this.getAvailable()) {
      this.log(`EmChannelDevice ${this._channelKey} restoring availability after data update`);
      await this.setAvailable().catch(() => {});
    }
  }

  async _updateCapability(cap, newValue) {
    if (newValue == null) return;

    if (!this.hasCapability(cap)) {
      this.log(
        `EmChannelDevice ${this._channelKey} missing capability ${cap}; ` +
        `skipping value=${newValue}`
      );
      return;
    }

    const oldValue = this.getCapabilityValue(cap);
    await this.setCapabilityValue(cap, newValue);

    if (newValue === oldValue) return;

    const app = this.homey.app;

    if (cap === 'measure_power') {
      app.triggerPowerChanged(this, newValue).catch(() => {});
    }
    if (cap === 'meter_power') {
      app.triggerMonthEnergy(this, newValue).catch(() => {});
    }
    if (cap === 'meter_power_week') {
      app.triggerWeekEnergy(this, newValue).catch(() => {});
    }
    if (cap === 'meter_power_day') {
      app.triggerDayEnergy(this, newValue).catch(() => {});
    }
  }

  async _monthlyToCumulative(rawMonthlyValue, meterKey, capabilityId) {
    if (rawMonthlyValue == null) return null;

    const monthly = Number(rawMonthlyValue);
    if (!Number.isFinite(monthly) || monthly < 0) return null;

    let state = this._cumulativeMeters[meterKey];

    if (!state || !Number.isFinite(Number(state.cumulative))) {
      const existingValue = this.getCapabilityValue(capabilityId);
      const existing = Number(existingValue);

      const baseline = existingValue != null && Number.isFinite(existing)
        ? Math.max(existing, monthly)
        : monthly;

      state = {
        lastMonthly: monthly,
        cumulative: baseline,
      };

      this._cumulativeMeters[meterKey] = state;
      await this.setStoreValue('cumulative_meters', this._cumulativeMeters);

      return baseline;
    }

    if (
      state.lastMonthly == null ||
      !Number.isFinite(Number(state.lastMonthly))
    ) {
      state.lastMonthly = monthly;
      await this.setStoreValue('cumulative_meters', this._cumulativeMeters);
      return Number(state.cumulative);
    }

    let delta = 0;

    if (monthly + ENERGY_RESET_EPSILON_KWH >= Number(state.lastMonthly)) {
      delta = Math.max(0, monthly - Number(state.lastMonthly));
    } else {
      // Monthly counter reset (normally at month boundary).
      delta = monthly;
    }

    state.lastMonthly = monthly;
    state.cumulative = Number(state.cumulative) + delta;

    await this.setStoreValue('cumulative_meters', this._cumulativeMeters);

    return Number(state.cumulative.toFixed(6));
  }

  async _applyEnergyRole() {
    if (this._energyRole === 'production') {
      await this.setClass('solarpanel');
      await this.setEnergy({
        meterPowerExportedCapability: 'meter_power.exported',
      });

      this.log(
        `Channel ${this._channelKey} configured as solar production ` +
        `(counter=${this._productionCounter}, invertPower=${this._invertPower})`
      );
      return;
    }

    await this.setClass('sensor');
    await this.setEnergy({
      cumulative: true,
      cumulativeImportedCapability: 'meter_power',
      cumulativeExportedCapability: 'meter_power.exported',
    });

    this.log(`Channel ${this._channelKey} configured as consumption`);
  }

  async onSettings({ newSettings }) {
    const previousRole = this._energyRole;

    if (newSettings.power_role !== undefined) {
      this._energyRole = newSettings.power_role;
    }

    if (
      newSettings.production_counter !== undefined &&
      ['monthEnergy', 'monthRetEnergy'].includes(newSettings.production_counter)
    ) {
      const counterChanged =
        newSettings.production_counter !== this._productionCounter;

      this._productionCounter = newSettings.production_counter;

      if (counterChanged && this._cumulativeMeters.production) {
        this._cumulativeMeters.production.lastMonthly = null;
        await this.setStoreValue('cumulative_meters', this._cumulativeMeters);
      }
    }

    if (newSettings.invert_power !== undefined) {
      this._invertPower = newSettings.invert_power === true;
    }

    if (this._energyRole !== previousRole) {
      await this._applyEnergyRole();
    }

    this.log(
      `Settings updated: role=${this._energyRole}, ` +
      `counter=${this._productionCounter}, invert=${this._invertPower}`
    );
  }

  async onDeleted() {
    this.log(`EmChannelDevice ch${this._channelId} deleted (key=${this._channelKey})`);
    this.homey.app.unregisterChannelHandler(this._deviceMac, this._channelId);
  }

}

module.exports = EmChannelDevice;
