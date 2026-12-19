import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../../../core/network/api_response.dart';
import '../../../core/theme/aera_colors.dart';
import '../../../core/theme/aera_radii.dart';
import '../../../core/theme/aera_typography.dart';
import '../../customers/data/customers_repository.dart';
import '../../customers/providers/customers_provider.dart';
import '../../customers/widgets/add_address_dialog.dart';

/// Service-address picker for the Create Job screen.
///
/// Shows the customer's addresses in a dropdown. When the customer has none,
/// it offers an inline "Add an address" step instead of a dead end: the new
/// address is saved, the customer is refreshed, and [onChanged] is called with
/// the new address id so job creation can carry on.
class ServiceAddressField extends ConsumerWidget {
  const ServiceAddressField({
    super.key,
    required this.customerId,
    required this.selectedAddressId,
    required this.onChanged,
  });

  final String customerId;
  final String? selectedAddressId;
  final ValueChanged<String?> onChanged;

  Future<void> _addAddress(BuildContext context) async {
    final created = await showDialog<ServiceAddress>(
      context: context,
      barrierDismissible: false,
      builder: (_) => AddAddressDialog(customerId: customerId),
    );
    if (created == null || !context.mounted) return;
    onChanged(created.id);
    ScaffoldMessenger.of(
      context,
    ).showSnackBar(const SnackBar(content: Text('Address added')));
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final detailAsync = ref.watch(customerDetailProvider(customerId));
    return detailAsync.when(
      loading: () => const Padding(
        padding: EdgeInsets.symmetric(vertical: 8),
        child: SizedBox(
          height: 16,
          width: 16,
          child: CircularProgressIndicator(strokeWidth: 2),
        ),
      ),
      error: (error, _) => Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            error is ApiException ? error.message : 'Could not load addresses',
            style: AeraTypography.bodySm.copyWith(color: AeraColors.danger),
          ),
          TextButton(
            onPressed: () => ref.invalidate(customerDetailProvider(customerId)),
            child: const Text('Try again'),
          ),
        ],
      ),
      data: (customer) {
        final addresses = customer.serviceAddresses;
        if (addresses.isEmpty) {
          if (customer.status != 'ACTIVE') {
            return Text(
              "This customer is archived, so you can't add an address. "
              'Pick another customer.',
              style: AeraTypography.bodySm,
            );
          }
          return Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                'This customer has no address yet. Add one so your '
                'technician knows where to go.',
                style: AeraTypography.bodySm,
              ),
              const SizedBox(height: 8),
              OutlinedButton.icon(
                onPressed: () => _addAddress(context),
                icon: const Icon(Icons.add_location_alt_outlined, size: 18),
                label: const Text('Add an address'),
                style: OutlinedButton.styleFrom(
                  foregroundColor: AeraColors.accent,
                  side: const BorderSide(color: AeraColors.line),
                  shape: RoundedRectangleBorder(
                    borderRadius: AeraRadii.borderMd,
                  ),
                ),
              ),
            ],
          );
        }
        final selected = addresses.any((a) => a.id == selectedAddressId)
            ? selectedAddressId
            : null;
        return DropdownButtonFormField<String>(
          initialValue: selected,
          isExpanded: true,
          decoration: InputDecoration(
            filled: true,
            fillColor: AeraColors.surface,
            contentPadding: const EdgeInsets.symmetric(
              horizontal: 14,
              vertical: 10,
            ),
            border: OutlineInputBorder(
              borderRadius: AeraRadii.borderMd,
              borderSide: const BorderSide(color: AeraColors.line),
            ),
            hintText: 'Select a service address',
          ),
          items: addresses
              .map(
                (a) => DropdownMenuItem(
                  value: a.id,
                  child: Text(
                    '${a.label} · ${a.formatted}',
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
              )
              .toList(),
          onChanged: onChanged,
        );
      },
    );
  }
}
