import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../../../core/network/api_response.dart';
import '../../../core/theme/aera_colors.dart';
import '../../../core/theme/aera_radii.dart';
import '../../../core/theme/aera_typography.dart';
import '../../../core/widgets/aera_button.dart';
import '../../../core/widgets/aera_card.dart';
import '../../../core/widgets/aera_status_chip.dart';
import '../../auth/providers/auth_provider.dart';
import '../../customers/data/customers_repository.dart';
import '../data/equipment_repository.dart';
import '../providers/equipment_provider.dart';
import 'add_equipment_sheet.dart';

/// "Equipment" card for the office customer screen: the customer's units
/// grouped by service address, each with its age, plus "Add unit" for
/// OWNER/DISPATCHER.
class CustomerEquipmentSection extends ConsumerWidget {
  const CustomerEquipmentSection({
    super.key,
    required this.customerId,
    required this.addresses,
    this.canAddUnits = true,
    this.today,
  });

  final String customerId;

  /// Sets the group order and headings.
  final List<ServiceAddress> addresses;

  /// False for an archived customer, which the server refuses new units for.
  /// The role check is applied on top of this.
  final bool canAddUnits;

  /// The date ages are measured against. Defaults to now; tests pin it.
  final DateTime? today;

  Future<void> _addUnit(BuildContext context) async {
    final messenger = ScaffoldMessenger.of(context);
    final unit = await showModalBottomSheet<Equipment>(
      context: context,
      isScrollControlled: true,
      useSafeArea: true,
      // Accidental swipes/taps must not discard half-entered details.
      isDismissible: false,
      enableDrag: false,
      backgroundColor: Colors.transparent,
      builder: (_) => AddOfficeEquipmentSheet(
        customerId: customerId,
        addresses: addresses,
      ),
    );
    if (unit == null) return;
    messenger.showSnackBar(const SnackBar(content: Text('Unit added')));
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final role = ref.watch(currentRoleProvider);
    final showAdd =
        canAddUnits && (role == 'OWNER' || role == 'DISPATCHER');
    final equipment = ref.watch(customerEquipmentProvider(customerId));
    final total = equipment.valueOrNull?.total;

    return AeraCard(
      padding: const EdgeInsets.all(16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            mainAxisAlignment: MainAxisAlignment.spaceBetween,
            children: [
              Text(
                total == null ? 'Equipment' : 'Equipment ($total)',
                style: AeraTypography.h3.copyWith(fontSize: 15),
              ),
              if (showAdd && addresses.isNotEmpty)
                TextButton.icon(
                  onPressed: () => _addUnit(context),
                  icon: const Icon(Icons.add, size: 16),
                  label: const Text(
                    'Add unit',
                    style: TextStyle(fontSize: 12, fontWeight: FontWeight.w700),
                  ),
                  style: TextButton.styleFrom(
                    foregroundColor: AeraColors.accent,
                    visualDensity: VisualDensity.compact,
                  ),
                ),
            ],
          ),
          if (showAdd && addresses.isEmpty)
            Text(
              'Add a service address before adding a unit.',
              style: AeraTypography.bodySm,
            ),
          const SizedBox(height: 10),
          equipment.when(
            skipLoadingOnReload: true,
            loading: () => const Padding(
              padding: EdgeInsets.symmetric(vertical: 12),
              child: Center(child: CircularProgressIndicator()),
            ),
            error: (error, _) => Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  error is ApiException
                      ? error.message
                      : 'Could not load equipment. Check your connection and '
                            'try again.',
                  style: AeraTypography.bodySm.copyWith(
                    color: AeraColors.danger,
                  ),
                ),
                const SizedBox(height: 8),
                AeraButton(
                  text: 'Try again',
                  height: 48,
                  variant: AeraButtonVariant.outline,
                  onPressed: () =>
                      ref.invalidate(customerEquipmentProvider(customerId)),
                ),
              ],
            ),
            data: _buildUnits,
          ),
        ],
      ),
    );
  }

  Widget _buildUnits(CustomerEquipment equipment) {
    final units = equipment.units;
    if (units.isEmpty) {
      return Text(
        'No units on file for this customer yet.',
        style: AeraTypography.bodySm,
      );
    }

    final asOf = today ?? DateTime.now();
    final knownIds = {for (final address in addresses) address.id};
    // A unit whose address is not in the (possibly cached) customer record is
    // still listed, so the heading count always matches what is shown.
    final others = units
        .where((unit) => !knownIds.contains(unit.serviceAddressId))
        .toList();

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        for (final address in addresses)
          if (units.any((unit) => unit.serviceAddressId == address.id))
            _AddressGroup(
              heading: address.formatted,
              units: units
                  .where((unit) => unit.serviceAddressId == address.id)
                  .toList(),
              today: asOf,
            ),
        if (others.isNotEmpty)
          _AddressGroup(heading: 'Other address', units: others, today: asOf),
        if (equipment.total > units.length)
          Text(
            'Showing the newest ${units.length} of ${equipment.total} units.',
            style: AeraTypography.bodySm,
          ),
      ],
    );
  }
}

class _AddressGroup extends StatelessWidget {
  const _AddressGroup({
    required this.heading,
    required this.units,
    required this.today,
  });

  final String heading;
  final List<Equipment> units;
  final DateTime today;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(heading, style: AeraTypography.bodySm.copyWith(fontSize: 11)),
          const SizedBox(height: 6),
          for (final unit in units) _UnitTile(unit: unit, today: today),
        ],
      ),
    );
  }
}

class _UnitTile extends StatelessWidget {
  const _UnitTile({required this.unit, required this.today});

  final Equipment unit;
  final DateTime today;

  @override
  Widget build(BuildContext context) {
    final label = unit.serviceAddressLabel;
    return Container(
      width: double.infinity,
      margin: const EdgeInsets.only(bottom: 8),
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: AeraColors.surfaceContainerLow,
        borderRadius: AeraRadii.borderMd,
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            '${unit.make} ${unit.model}'.trim(),
            style: AeraTypography.bodyMedium.copyWith(
              fontWeight: FontWeight.w600,
              color: AeraColors.ink,
            ),
          ),
          const SizedBox(height: 2),
          Text(
            [unit.type, ?label].join(' · '),
            style: AeraTypography.bodySm,
          ),
          const SizedBox(height: 2),
          Text(unit.ageDescription(today), style: AeraTypography.bodySm),
          if (unit.serialNumber != null) ...[
            const SizedBox(height: 2),
            Text('Serial: ${unit.serialNumber}', style: AeraTypography.bodySm),
          ],
          if (unit.isReplacementCandidate(today)) ...[
            const SizedBox(height: 8),
            const AeraStatusChip(
              label: 'Replacement candidate',
              type: AeraStatusType.warning,
            ),
          ],
        ],
      ),
    );
  }
}
