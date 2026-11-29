package com.synapsedesk.gateway.common.validation;

import static org.assertj.core.api.Assertions.assertThat;

import jakarta.validation.Valid;
import java.lang.reflect.AnnotatedElement;
import java.lang.reflect.Constructor;
import java.lang.reflect.Executable;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.lang.reflect.Parameter;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.OptionalDouble;
import java.util.OptionalInt;
import java.util.OptionalLong;
import org.junit.jupiter.api.Test;
import org.springframework.context.annotation.ClassPathScanningCandidateComponentProvider;

/**
 * No {@code @Valid} on a container: a field, a getter's return, or a parameter whose
 * type is a list, set, map, optional or array.
 *
 * <p>Hibernate Validator deprecates that form (HV000271, logged once per element on
 * first use) and cascades into the elements anyway. The form that says the same thing
 * is on the type argument, {@code List<@Valid X>}, and a list of values with no
 * constraints of their own ({@code List<UUID>}) needs neither.
 *
 * <p>Reflection sees only the declaration-level annotation, so the type-argument form
 * passes. Scanned from every class in the gateway, so a DTO added with the old form is
 * held without anyone listing it.
 */
class ValidOnContainerTest {

  @Test
  void noFieldGetterOrParameterCarriesValidOnAContainer() throws Exception {
    ClassPathScanningCandidateComponentProvider scanner =
      new ClassPathScanningCandidateComponentProvider(false);
    scanner.addIncludeFilter((reader, factory) -> true);

    List<String> offenders = new ArrayList<>();
    int scanned = 0;

    for (var candidate : scanner.findCandidateComponents(
      "com.synapsedesk.gateway"
    )) {
      Class<?> type = Class.forName(candidate.getBeanClassName());
      scanned += 1;

      for (Field field : type.getDeclaredFields()) {
        check(field, field.getType(), type, field.getName(), offenders);
      }
      for (Method method : type.getDeclaredMethods()) {
        check(
          method,
          method.getReturnType(),
          type,
          method.getName(),
          offenders
        );
        parameters(method, type, offenders);
      }
      for (Constructor<?> constructor : type.getDeclaredConstructors()) {
        parameters(constructor, type, offenders);
      }
    }

    // A floor: a scan that found nothing would agree with everything.
    assertThat(scanned).isGreaterThan(500);
    assertThat(offenders).isEmpty();
  }

  private static void parameters(
    Executable executable,
    Class<?> owner,
    List<String> offenders
  ) {
    for (Parameter parameter : executable.getParameters()) {
      check(
        parameter,
        parameter.getType(),
        owner,
        executable.getName() + "(" + parameter.getName() + ")",
        offenders
      );
    }
  }

  private static void check(
    AnnotatedElement element,
    Class<?> declared,
    Class<?> owner,
    String name,
    List<String> offenders
  ) {
    if (element.isAnnotationPresent(Valid.class) && isContainer(declared)) {
      offenders.add(owner.getSimpleName() + "." + name);
    }
  }

  /** A type Hibernate Validator extracts values from. */
  private static boolean isContainer(Class<?> type) {
    return (
      type.isArray() ||
      Iterable.class.isAssignableFrom(type) ||
      Map.class.isAssignableFrom(type) ||
      type == Optional.class ||
      type == OptionalInt.class ||
      type == OptionalLong.class ||
      type == OptionalDouble.class
    );
  }
}
